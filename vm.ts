// One machine per Durable Object: unkernel (Linux in wasm, aarch64 user space under kwemu) with
// its data disk on PagedDisk. The VM lifecycle follows computerplease's src/tenant.ts
// (https://github.com/southpolesteve/computerplease, MIT): one kernel per isolate, boot inside a
// live request, and every guest wait driven from a live request.
import "./wait-async";
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { BaseDisk, createKernel, type KernelInstance, type Pty } from "unkernel/web";
import kernelWasm from "unkernel/unkernel.wasm";
import { baseById, ensureBase } from "./base";
import { GuestNet } from "./net";
import { Agent } from "./agent";
import { DEFAULT_HOOKS, HOOKS_FILE, cgiEnv, cgiResponse, matchHook, parseHooks, type Hook } from "./hooks";
import { nextRun, parseCrontab } from "./cron";
import { spendAiTokens, takeAiCall, type LimitEnv } from "./limits";
import type { HostCommandContext } from "unkernel/web";
import { PagedDisk, readHead, type Bucket, type DiskStats, type MissMode, type Storage } from "./paged-disk";

if (!("location" in globalThis)) {
	Object.defineProperty(globalThis, "location", { value: new URL("https://unkernel.invalid/") });
}

export interface Env extends LimitEnv {
	SWARM: DurableObjectNamespace<import("./swarm").Swarm>;
	VM: DurableObjectNamespace<Vm>;
	BUCKET: R2Bucket;
	ASSETS: Fetcher;
	ADMIN_TOKEN?: string;
	MISS_MODE?: string;
	FOLD_BYTES?: string;
	RAM_PAGES?: string;
	PCACHE_PAGES?: string;
	GUEST_MIB?: string;
	PUBLIC_URL?: string;
	BASE_ID?: string;
	CRON_MIN_INTERVAL_S?: string;
	CRON_MAX_UNATTENDED?: string;
	TIDY_AFTER_MIN?: string;
	AI: Ai;
}

// unkernel runs one kernel per thread, and Cloudflare may put several objects in one isolate.
// The holder is named: an object that was reset (storage timeout, memory) leaves its kernel's
// lock behind in the isolate, and a fresh instance of the same machine would otherwise be
// refused until the isolate went away. Cloudflare runs one instance of an object at a time, so
// a holder with our own name is dead: stop its kernel and take over.
let kernelHolder: { m: string; vm?: KernelInstance } | null = null;
async function acquireKernel(m: string) {
	const deadline = Date.now() + 10_000;
	while (kernelHolder) {
		if (kernelHolder.m === m) {
			console.log(`[kernel] taking over from a reset instance of ${m}`);
			await kernelHolder.vm?.stop().catch(() => {});
			break;
		}
		if (Date.now() >= deadline) throw new Error("another machine holds this isolate's kernel");
		await new Promise(r => setTimeout(r, 100));
	}
	const holder = { m };
	kernelHolder = holder;
	return holder as { m: string; vm?: KernelInstance };
}
function releaseKernel(holder: { m: string }) {
	if (kernelHolder === holder) kernelHolder = null;
}

const HOOKS_HELP = `${HOOKS_FILE}, one rule a line:  METHOD  PATH  ACTION
  GET       /hello   run echo hi                     a command per request: the body on stdin,
                                                     REQUEST_METHOD PATH_INFO QUERY_STRING HTTP_* set,
                                                     stdout is the response (CGI headers optional)
  *         /api/*   port 3000 node api.js           forward to a server; start it if nothing listens
METHOD: GET, GET,POST or *.  PATH: exact, or ending in * for a prefix.
The computer sleeps when idle and boots for a request, so endpoints cost nothing between calls.
Anyone with the URL can call them. From inside, test with: hooks call [METHOD] /path [BODY]
`;
const HOOKS_EXAMPLE = (url: string) => `# ${HOOKS_FILE}: what ${url} does. First matching line wins. \`hooks\` checks it.
# METHOD  PATH      ACTION
GET       /hello    run echo "hello from a computer made of pages. it is $(date -u)."
GET       /env      run env | sort
POST      /echo     run cat
#POST     /deploy   run cd /root/site && git pull && python3 build.py
#*        /*        port 8080 python3 -m http.server 8080
`;
const hooksPrompt = (url: string) => [
	`This computer has a public URL: ${url} (anyone with it can call it). ${HOOKS_FILE} routes its requests, one rule a line, first match wins:`,
	"  GET /hello run echo hi        (a command per request; body on stdin; REQUEST_METHOD, PATH_INFO, QUERY_STRING and HTTP_* headers in the environment; stdout is the response, with optional CGI headers like `Content-Type: text/html` and a blank line first)",
	"  * /* port 8080 python3 -m http.server 8080        (forward to a server on that port, starting it with the command if nothing listens)",
	`METHOD is GET, GET,POST or *; PATH is exact or ends in * for a prefix. Without ${HOOKS_FILE}, every request goes to port 8080 and /root/serve.sh is run to start a server there. The computer sleeps between requests and boots for one, so a server must be startable from its hook. \`hooks\` prints the URL and checks the file. The public URL is not reachable from inside this computer (Cloudflare addresses are blocked here): test with \`hooks call GET /path\` (or \`hooks call POST /path 'body'\`), which sends the request through the same router.`,
].join("\n");
const text = (status: number, body: string) => ({ status, headers: [["content-type", "text/plain; charset=utf-8"]] as [string, string][], body: new TextEncoder().encode(body).buffer as ArrayBuffer });
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const MODES: MissMode[] = ["prefill", "pump", "direct"];

const diff = (a: DiskStats, b: DiskStats) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v - b[k as keyof DiskStats]]).filter(([, v]) => v)) as Partial<DiskStats>;

export interface ExecReply {
	stdout: string;
	stderr: string;
	code: number | null;
	ms: number;
	boot?: BootInfo;
	timedOut?: boolean;
	pendingMisses?: number;
	disk: Partial<DiskStats>;
}
export interface BootInfo { ms: number; prefill?: { pages: number; fetched: number; ms: number }; mode: MissMode; attempts: number }

export class Vm extends DurableObject<Env> {
	#disk?: PagedDisk;
	#diskOpening?: Promise<PagedDisk>;
	#guest?: Promise<KernelInstance>;
	#boot?: BootInfo;
	#sessions = new Set<Session>();
	#lastUse = Date.now();
	#poisoned = false;
	// Host commands (`agent`) start on the kernel's vsock path, where Worker I/O cannot begin.
	// Each becomes its own request to this object (runHostJob), started by whichever live request
	// is driving the guest (see #drive), as computerplease's host bridge does.
	#jobs = new Map<string, () => Promise<void>>();
	#starts: string[] = [];
	#hostNeed?: { promise: Promise<void>; resolve: () => void };
	#vm?: KernelInstance;
	#agent?: Agent;
	#hooks?: { at: number; exists: boolean; hooks: Hook[]; errors: string[] };
	#starting = new Map<number, Promise<boolean>>();

	/** Run `until` in this request, serving the guest's disk misses and starting host commands. */
	async #drive<T>(disk: PagedDisk, until: Promise<T>): Promise<T> {
		const done = until.then(v => ({ v }));
		for (;;) {
			const r = await Promise.race([done, disk.needed().then(() => null), this.#hostNeeded().then(() => null)]);
			if (r) return r.v;
			await disk.pump();
			for (const token of this.#starts.splice(0)) {
				const self = this.env.VM.get(this.ctx.id) as unknown as { runHostJob(t: string): Promise<void> };
				this.ctx.waitUntil(self.runHostJob(token).catch(e => console.log(`[host] job ${token}: ${e}`)));
			}
		}
	}

	#hostNeeded(): Promise<void> {
		if (this.#starts.length) return Promise.resolve();
		if (!this.#hostNeed) {
			let resolve!: () => void;
			this.#hostNeed = { promise: new Promise<void>(r => (resolve = r)), resolve };
		}
		return this.#hostNeed.promise;
	}

	/** A host command's whole run, in a request of its own. */
	async runHostJob(token: string) {
		const job = this.#jobs.get(token);
		this.#jobs.delete(token);
		if (job) await job();
	}

	#hostCommand(run: () => Promise<number>): Promise<number> {
		return new Promise<number>(resolve => {
			const token = crypto.randomUUID();
			this.#jobs.set(token, async () => {
				let code = 1;
				try { code = await run(); } catch (e) { console.log(`[host] ${e}`); }
				resolve(code);
			});
			this.#starts.push(token);
			this.#hostNeed?.resolve();
			this.#hostNeed = undefined;
		});
	}

	#agentCommand(disk: PagedDisk) {
		this.#agent ??= new Agent(this.ctx.storage.kv, this.env.AI, async (argv, o) => {
			const vm = this.#vm;
			if (!vm) throw new Error("the machine is not running");
			const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutS * 1000)]);
			try {
				const r = await this.#drive(disk, vm.exec(argv[0], argv.slice(1), { user: o.uid, cwd: o.cwd, env: { TERM: "dumb" }, signal, timeout: 10_000 }));
				return { code: r.exitCode, out: r.stdout + r.stderr, timedOut: false };
			} catch (e) {
				if (signal.aborted && !o.signal.aborted) return { code: null, out: "", timedOut: true };
				throw e;
			}
		}, () => takeAiCall(this.env), u => spendAiTokens(this.env, u));
		const agent = this.#agent;
		agent.about = async () => hooksPrompt(await this.#publicUrl(disk.machine));
		return {
			agent: (c: HostCommandContext) => this.#hostCommand(() => agent.run(c)),
			hooks: (c: HostCommandContext) => this.#hostCommand(() => this.#hooksCommand(c, disk)),
		};
	}

	async #publicUrl(m: string) {
		return `${(this.env.PUBLIC_URL ?? "https://pagedb-vm-disk.do-pool-lab.workers.dev").replace(/\/$/, "")}/p/${await this.previewId(m)}/`;
	}

	/** `hooks` in the guest: this machine's public URL and what /root/hooks does with it. */
	async #hooksCommand(c: HostCommandContext, disk: PagedDisk): Promise<number> {
		const writer = c.stdout.getWriter();
		const say = (s: string) => writer.write(s).catch(() => {});
		try {
			const vm = this.#vm;
			if (!vm) return 1;
			const url = await this.#publicUrl(disk.machine);
			if (c.args[0] === "init") {
				const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", `test -e ${HOOKS_FILE} && echo exists || cat > ${HOOKS_FILE}`], { user: "root", input: HOOKS_EXAMPLE(url), timeout: 10_000 }));
				await say(r.stdout.includes("exists") ? `${HOOKS_FILE} already exists.\n` : `wrote ${HOOKS_FILE}. try: curl ${url}hello\n`);
				if (r.stdout.includes("exists")) return 1;
			} else if (c.args[0] === "call") {
				// The public URL is a Cloudflare address, which the guest's sockets can't reach: route the
				// request here instead, through the same code as /p/.
				const rest = c.args.slice(1);
				const method = rest[0] && !rest[0].startsWith("/") ? rest.shift()!.toUpperCase() : "GET";
				const path = rest.shift();
				if (!path?.startsWith("/")) { await say("usage: hooks call [METHOD] /path [BODY]\n"); return 2; }
				this.#hooks = undefined;
				const body = rest.length ? new TextEncoder().encode(rest.join(" ")).buffer as ArrayBuffer : null;
				const r = await this.proxy(disk.machine, path, method, body ? [["content-type", "text/plain"]] : [], body);
				await say(`${r.status} ${r.headers.find(([k]) => /^content-type$/i.test(k))?.[1] ?? ""}\n${new TextDecoder().decode(r.body)}`);
				return r.status < 400 ? 0 : 1;
			} else if (c.args.length) {
				await say(`usage: hooks                          show this computer's public URL and what it does
       hooks init                     write an example ${HOOKS_FILE}
       hooks call [METHOD] /path [BODY]   call it from inside (the public URL isn't reachable from here)
`);
				return c.args[0] === "-h" || c.args[0] === "--help" ? 0 : 2;
			}
			const file = await this.#readHooks(vm, disk, true);
			await say(`public URL: ${url}\n\n`);
			if (!file.exists) await say(`no ${HOOKS_FILE}: every request goes to port 8080${"\n"}  (if nothing listens there, /root/serve.sh is run to start it).${"\n"}\n`);
			else {
				await say(`${HOOKS_FILE} (first match wins):\n`);
				for (const h of file.hooks) {
					const m = h.methods === "*" ? "*" : h.methods.join(",");
					const p = h.prefix ? (h.path === "/" ? "/*" : h.path + "/*") : h.path;
					const a = h.action.kind === "run" ? `run ${h.action.cmd}` : `port ${h.action.port}${h.action.start ? ` (starts: ${h.action.start})` : ""}`;
					await say(`  ${m.padEnd(9)} ${url.replace(/\/$/, "")}${p}  ->  ${a}\n`);
				}
				for (const e of file.errors) await say(`  error: ${e}\n`);
				await say("\n");
			}
			await say(HOOKS_HELP);
			return file.errors.length ? 1 : 0;
		} finally {
			writer.releaseLock();
		}
	}

	/** A public machine exists once minted (by /new or a fork), or if it already holds a machine. */
	async known(m: string): Promise<boolean> {
		const kv = this.ctx.storage.kv;
		if (kv.get<string>("machine") === m || kv.get<string>("minted") === m) return true;
		// A machine whose object was wiped still has its head in R2.
		if (await readHead(this.env.BUCKET as unknown as Bucket, m)) { kv.put("minted", m); return true; }
		return false;
	}

	/** Called by the Worker when it hands out this id. */
	mint(m: string) {
		this.ctx.storage.kv.put("minted", m);
	}

	#machine(m: string) {
		const kv = this.ctx.storage.kv;
		const bound = kv.get<string>("machine");
		if (bound && bound !== m) throw new Error(`this object is machine ${bound}`);
		if (!bound) kv.put("machine", m);
	}

	async #openDisk(m: string): Promise<PagedDisk> {
		this.#machine(m);
		if (this.#disk) return this.#disk;
		this.#diskOpening ??= (async () => {
			// A machine keeps the base it was made from (in its SQLite, or its head in R2; a fork
			// inherits its parent's). New machines get BASE_ID (the 100 GiB image), else the kernel's template.
			let bound: string | undefined;
			try { bound = this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'baseId'").toArray()[0]?.v; } catch {}
			bound ??= (await readHead(this.env.BUCKET as unknown as Bucket, m))?.baseId;
			bound ??= this.env.BASE_ID;
			const base = bound ? await baseById(this.env.BUCKET as unknown as Bucket, bound) : await ensureBase(this.env.BUCKET, kernelWasm);
			const mode = (this.ctx.storage.kv.get<string>("missMode") ?? this.env.MISS_MODE ?? "prefill") as MissMode;
			const disk = await PagedDisk.open({
				storage: this.ctx.storage as unknown as Storage, // SqlStorage, typed loosely in paged-disk.ts
				bucket: this.env.BUCKET,
				cache: await caches.open("vmdisk"),
				machine: m,
				base,
				missMode: mode,
				ramPages: Number(this.env.RAM_PAGES ?? 128),
				pcachePages: Number(this.env.PCACHE_PAGES ?? 4096),
				log: s => console.log(s),
			});
			disk.cacheSalt = this.ctx.storage.kv.get<string>("cacheSalt") ?? "";
			return (this.#disk = disk);
		})().finally(() => { this.#diskOpening = undefined; });
		return this.#diskOpening;
	}

	/**
	 * After an isolate memory reset, this instance's storage handle can fail every query (as
	 * computerplease found), so every guest block I/O fails and ext4 will not mount. Drop the
	 * instance; the Worker retries on a fresh one.
	 */
	#checkStorage() {
		try {
			this.ctx.storage.sql.exec("SELECT 1");
		} catch (e) {
			console.log(`[storage] broken handle: ${(e as Error)?.message}`);
			this.ctx.abort("storage handle broken after a memory reset; object was reset");
		}
	}

	async #ensure(m: string): Promise<{ vm: KernelInstance; disk: PagedDisk; booted?: BootInfo }> {
		this.#lastUse = Date.now();
		this.#checkStorage();
		const disk = await this.#openDisk(m);
		// Every use pushes the tidy back; the alarm is moved lazily (alarm() reschedules).
		this.ctx.storage.kv.put("tidyAt", Date.now() + this.#tidyMs);
		if (this.#guest) return { vm: await this.#guest, disk };
		const boot = (this.#guest = this.#start(disk).catch(e => {
			this.#guest = undefined;
			this.#checkStorage();
			throw e;
		}));
		const vm = await boot;
		await this.#schedule();
		this.#cronSoon(disk, true);
		return { vm, disk, booted: this.#boot };
	}

	async #start(disk: PagedDisk): Promise<KernelInstance> {
		const t0 = Date.now();
		let prefill: BootInfo["prefill"];
		// A machine with a big page map (a fork of an installed template) fetches lazily: prefilling
		// would copy every page it inherited into this object before it could boot.
		if (disk.missMode === "prefill" && disk.mappedPages > 256) disk.missMode = "pump";
		if (disk.missMode === "prefill") {
			const p0 = Date.now();
			prefill = { ...(await disk.prefill()), ms: Date.now() - p0 };
		}
		const res = await this.env.ASSETS.fetch("https://assets.internal/alpine.erofs");
		if (!res.ok) throw new Error("missing alpine.erofs asset");
		const distro = new Uint8Array(await res.arrayBuffer());
		const holder = await acquireKernel(disk.machine);
		try {
			for (let attempt = 1; ; attempt++) {
				const vm = await this.#drive(disk, createKernel({
					kernel: kernelWasm,
					jit: false,
					memoryMiB: Number(this.env.GUEST_MIB ?? 64),
					memoryFallbackMiB: [],
					distro: new BaseDisk({ size: distro.length, read: (at, n) => distro.subarray(at, at + n) }),
					disks: [disk],
					net: new GuestNet(),
					commands: this.#agentCommand(disk),
					log: s => {
						console.log(s);
						// The isolate went over 128 MB (often while allocating this guest) and this
						// instance's storage now fails; block I/O reports it here.
						if (/exceeded its memory limit/.test(s)) this.#poisoned = true;
					},
				}));
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), 8000);
				try {
					// Same as computerplease: the root's upper layer is on the data disk, and /data is
					// mounted sync so each guest write reaches SQLite before the guest moves on.
					// The guest's clock comes from the host at boot but starts ~2 s behind (Workers' clock
					// stands still while the boot computes) and drifts; set it now, and again at each
					// crontab read and before each cron job.
					const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", `date -u -s @${Math.round(Date.now() / 1000)} >/dev/null 2>&1; ` + "if grep -qx 'upper=data' /run/kw-base && mount -o remount,sync /data; then exit 0; fi; cat /run/kw-base >&2; dmesg | grep -iE 'wdb|ext4|kwblk|i/o|error|overlay' | tail -25 >&2; exit 1"], { user: "root", signal: controller.signal, timeout: 7500 }));
					if (r.exitCode !== 0) throw new Error(`guest setup failed: ${r.stderr}`);
					this.#boot = { ms: Date.now() - t0, prefill, mode: disk.missMode, attempts: attempt };
					console.log(`[boot] ${JSON.stringify(this.#boot)}`);
					holder.vm = vm;
					this.ctx.waitUntil(vm.exited.finally(() => releaseKernel(holder)));
					this.#vm = vm;
					return vm;
				} catch (e) {
					await vm.stop();
					if (this.#poisoned) this.ctx.abort("isolate exceeded its memory limit during boot; object was reset");
					if (!controller.signal.aborted || attempt >= 3) throw e;
				} finally {
					clearTimeout(timer);
				}
			}
		} catch (e) {
			releaseKernel(holder);
			throw e;
		}
	}

	/** Run a command as root; the reply carries what the disk did meanwhile. */
	async exec(m: string, cmd: string, timeoutMs = 120_000): Promise<ExecReply> {
		const { vm, disk, booted } = await this.#ensure(m);
		const before = { ...disk.stats };
		const t0 = Date.now();
		const signal = AbortSignal.timeout(timeoutMs);
		try {
			const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", cmd], { user: "root", signal, timeout: 10_000 }));
			return { stdout: r.stdout, stderr: r.stderr, code: r.exitCode, ms: Date.now() - t0, boot: booted, disk: diff(disk.stats, before) };
		} catch (e) {
			if (!signal.aborted) throw e;
			return { stdout: "", stderr: String(e), code: null, ms: Date.now() - t0, boot: booted, timedOut: true, pendingMisses: disk.info().pendingMisses, disk: diff(disk.stats, before) };
		} finally {
			this.#lastUse = Date.now();
			this.#visited();
			this.#maybeFold();
			this.#cronSoon(disk);
		}
	}

	/** Fold in the background of the request that just used the guest, once the overlay is big. */
	#maybeFold() {
		const disk = this.#disk;
		if (!disk || disk.folding || disk.ovlBytes < Number(this.env.FOLD_BYTES ?? 4 << 20)) return;
		this.ctx.waitUntil(disk.fold().catch(e => console.log(`[fold] failed: ${e}`)));
	}

	/** A root shell on a pty, for the browser terminal. */
	async open(m: string, cols: number, rows: number): Promise<Session> {
		const { vm, disk } = await this.#ensure(m);
		const pty = await this.#drive(disk, vm.spawn("/bin/sh", ["-l"], { user: "root", pty: true, cols, rows, term: "xterm-256color" }));
		this.#visited();
		const session = new Session(pty, p => this.#drive(disk, p), () => {
			this.#sessions.delete(session);
			this.#lastUse = Date.now();
			this.#cronSoon(disk);
		}, () => { this.#maybeFold(); this.#cronSoon(disk); });
		this.#sessions.add(session);
		return session;
	}

	async info(m: string) {
		const disk = await this.#openDisk(m);
		return { running: !!this.#guest, sessions: this.#sessions.size, boot: this.#boot, cron: this.#cronInfo(), ...disk.info() };
	}

	async fold(m: string) {
		const disk = await this.#openDisk(m);
		return await disk.fold();
	}

	/** Forget cached pages; with `edge`, also stop using the edge cache's copies (next reads hit R2). */
	async evict(m: string, edge = false) {
		const disk = await this.#openDisk(m);
		disk.evictCache();
		if (edge) {
			disk.cacheSalt = crypto.randomUUID().slice(0, 8);
			this.ctx.storage.kv.put("cacheSalt", disk.cacheSalt);
		}
		return disk.info();
	}

	async setMode(m: string, mode: MissMode) {
		if (!MODES.includes(mode)) throw new Error(`mode is one of ${MODES.join(", ")}`);
		this.#machine(m);
		this.ctx.storage.kv.put("missMode", mode);
		if (this.#disk) this.#disk.missMode = mode;
		return { mode, running: !!this.#guest, note: this.#guest ? "applies to misses from now on; prefill itself runs at the next boot" : undefined };
	}

	/**
	 * A request to the machine's public URL (/p/<pid>/...), routed by /root/hooks (hooks.ts): a
	 * command run per request, or a server on a port, started if nothing listens there. The machine
	 * boots for it if it was asleep. Without /root/hooks: port 8080, started by /root/serve.sh.
	 */
	async proxy(m: string, pathAndQuery: string, method: string, headers: [string, string][], body: ArrayBuffer | null): Promise<{ status: number; headers: [string, string][]; body: ArrayBuffer }> {
		const { vm, disk } = await this.#ensure(m);
		const q = pathAndQuery.indexOf("?");
		const path = q < 0 ? pathAndQuery : pathAndQuery.slice(0, q), query = q < 0 ? "" : pathAndQuery.slice(q);
		try {
			const file = await this.#readHooks(vm, disk);
			const hook = matchHook(file.exists ? file.hooks : DEFAULT_HOOKS, method, path);
			if (!hook) return text(404, `No hook for ${method} ${path} in ${HOOKS_FILE}.\n${file.errors.map(e => e + "\n").join("")}`);
			if (hook.action.kind === "run") return await this.#runHook(vm, disk, hook.action.cmd, method, path, query, headers, body);
			const { port, start } = hook.action;
			if (!file.exists) {
				const has = await this.#drive(disk, vm.exec("/bin/sh", ["-c", "test -f /root/serve.sh && echo yes"], { user: "root", timeout: 10_000 }));
				if (!has.stdout.includes("yes")) return text(502, "Nothing is serving on port 8080 in this computer. Start a server there (for example: cd ~/site/public && python3 -m http.server 8080), put a start command in /root/serve.sh, or route requests in /root/hooks (run `hooks` in the computer to see how).\n");
			}
			const ask = async () => {
				const r = await this.#drive(disk, vm.fetch(`http://127.0.0.1:${port}${pathAndQuery}`, { method, headers, body: body && method !== "GET" && method !== "HEAD" ? body : undefined }));
				const buf = await this.#drive(disk, r.arrayBuffer());
				return { status: r.status, headers: [...r.headers].filter(([k]) => !/^(connection|keep-alive|transfer-encoding)$/i.test(k)) as [string, string][], body: buf };
			};
			try {
				return await ask();
			} catch (first) {
				if (!start) return text(502, `Nothing is listening on port ${port} in this computer (${HOOKS_FILE} line ${hook.line}). Add a start command after the port to start it on demand.\n`);
				if (!(await this.#startServer(vm, disk, port, start))) throw first;
				try { return await ask(); } catch {
					const log = await this.#drive(disk, vm.exec("/bin/sh", ["-c", `tail -c 2000 /tmp/hook-${port}.log`], { user: "root", timeout: 10_000 }));
					return text(502, `Started \`${start}\` for port ${port}, but nothing answered there within 40 s. Its output (/tmp/hook-${port}.log):\n${log.stdout}`);
				}
			}
		} finally {
			this.#lastUse = Date.now();
		}
	}

	/** /root/hooks, read at most every 3 s (a request costs one cat in the guest). */
	async #readHooks(vm: KernelInstance, disk: PagedDisk, fresh = false) {
		if (!fresh && this.#hooks && Date.now() - this.#hooks.at < 3000) return this.#hooks;
		const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", `test -f ${HOOKS_FILE} && echo HOOKS && cat ${HOOKS_FILE}`], { user: "root", timeout: 10_000 }));
		const exists = r.stdout.startsWith("HOOKS\n");
		const { hooks, errors } = exists ? parseHooks(r.stdout.slice(6)) : { hooks: [], errors: [] };
		return (this.#hooks = { at: Date.now(), exists, hooks, errors });
	}

	/** Start a port hook's server once, however many requests are waiting for it. */
	#startServer(vm: KernelInstance, disk: PagedDisk, port: number, start: string): Promise<boolean> {
		let p = this.#starting.get(port);
		if (!p) {
			p = (async () => {
				const cmd = `(cd /root && setsid sh -c ${shq(start)} </dev/null >/tmp/hook-${port}.log 2>&1 &)`;
				await this.#drive(disk, vm.exec("/bin/sh", ["-c", cmd], { user: "root", timeout: 10_000 }));
				// The guest only runs while a request drives it: wait by driving, or the server never starts.
				// ~40 s: workerd's first start in a fresh fork pages its binary in from R2 (~20 s).
				for (let i = 0; i < 80; i++) {
					await this.#drive(disk, new Promise(r => setTimeout(r, 500)));
					try { await this.#drive(disk, vm.fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" })); return true; } catch {}
				}
				return false;
			})().finally(() => this.#starting.delete(port));
			this.#starting.set(port, p);
		}
		return p;
	}

	/** A run hook: the command gets the request CGI-style; its stdout is the response. */
	async #runHook(vm: KernelInstance, disk: PagedDisk, cmd: string, method: string, path: string, query: string, headers: [string, string][], body: ArrayBuffer | null) {
		const signal = AbortSignal.timeout(60_000);
		try {
			const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", cmd], {
				user: "root", cwd: "/root", env: cgiEnv(method, path, query, headers),
				input: body ? new Uint8Array(body) : "", encoding: "buffer", maxBuffer: 8 << 20, signal, timeout: 10_000,
			}));
			if (r.exitCode !== 0) {
				const out = new TextDecoder().decode(r.stderr).slice(-2000) + new TextDecoder().decode(r.stdout).slice(-2000);
				return text(500, `The hook exited with ${r.exitCode ?? "signal " + r.signal}:\n${out}`);
			}
			const res = cgiResponse(r.stdout);
			return { status: res.status, headers: res.headers, body: res.body.slice().buffer as ArrayBuffer };
		} catch (e) {
			if (signal.aborted) return text(504, "The hook ran for more than 60 s.\n");
			throw e;
		}
	}

	/** The public preview id for this machine: derived with a secret, so it doesn't reveal the machine's key. */
	async previewId(m: string): Promise<string> {
		this.#machine(m);
		const kv = this.ctx.storage.kv;
		let pid = kv.get<string>("previewId");
		if (!pid) {
			const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`preview:${m}:${this.env.ADMIN_TOKEN ?? ""}`)));
			pid = [...h.subarray(0, 10)].map(b => b.toString(16).padStart(2, "0")).join("");
			await this.env.BUCKET.put(`vm/preview/${pid}`, m);
			kv.put("previewId", pid);
		}
		return pid;
	}

	/** Stop the guest (no clean shutdown: /data is sync-mounted and ext4 journals). */
	async stop(m: string) {
		this.#machine(m);
		for (const s of [...this.#sessions]) await s.close();
		const guest = this.#guest;
		this.#guest = undefined;
		this.#boot = undefined;
		if (!guest) return { stopped: false };
		const vm = await guest.catch(() => null);
		if (vm && this.#disk && !this.#inCron) await this.#cronSync(this.#disk, vm);
		if (vm) {
			await vm.stop();
			await vm.exited.catch(() => {});
		}
		this.#disk?.detach();
		this.#vm = undefined;
		await this.ctx.storage.sync();
		return { stopped: true };
	}

	/**
	 * Fork without stopping: flush the guest's page cache, then snapshot the disk as of that
	 * instant (PagedDisk.forkTo). The new machine boots from the snapshot in its own object;
	 * this one keeps running. Processes and memory are not copied, only the disk.
	 */
	async fork(m: string, to: string) {
		const disk = await this.#openDisk(m);
		const guest = this.#guest && await this.#guest.catch(() => undefined);
		if (guest) await this.#drive(disk, guest.exec("/bin/sync", [], { user: "root", timeout: 10_000, signal: AbortSignal.timeout(20_000) })).catch(e => console.log(`[fork] sync: ${e}`));
		const t0 = Date.now();
		const head = await disk.forkTo(to);
		return { to, gen: head.gen, ms: Date.now() - t0, running: !!guest };
	}

	/** Stop, fold everything, publish the head: the machine now lives entirely in R2. */
	async checkpoint(m: string) {
		await this.stop(m);
		const disk = await this.#openDisk(m);
		const fold = await disk.fold();
		// Don't rewrite a head that's already current: R2 limits writes to one object, and a
		// template is checkpointed by every fork that starts from it.
		const current = fold ? null : await readHead(this.env.BUCKET as unknown as Bucket, m);
		const head = fold?.head ?? (current && current.gen === disk.gen ? current : await disk.publishHead());
		return { fold: fold && { ...fold, head: undefined }, head };
	}

	/** Checkpoint, then drop every byte of local state. The next open rebuilds from R2. */
	async reset(m: string) {
		const c = await this.checkpoint(m);
		this.#disk = undefined;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		return { ...c, reset: true };
	}

	// ---------------- cron, for a machine that sleeps ----------------
	// The guest's crontab (/etc/crontabs/root, `crontab -e`) is read by the host; an alarm wakes
	// the machine at the next due minute, runs the due jobs as root (output appended to
	// /var/log/cron.log), and puts it back to sleep if nobody was using it.
	#cronRead = 0;
	#cronBusy = false;
	#inCron = false;

	#cronPending = false;
	/** Read the crontab soon: at once, or 20 s after the last read (deferred, never dropped, so an edit is always seen). */
	#cronSoon(disk: PagedDisk, now = false) {
		if (this.#cronPending) return;
		const wait = now ? 0 : Math.max(0, this.#cronRead + 20_000 - Date.now());
		this.#cronPending = true;
		this.ctx.waitUntil((async () => {
			if (wait) await this.#drive(disk, new Promise(r => setTimeout(r, wait)));
			this.#cronPending = false;
			const vm = this.#vm;
			if (vm && !this.#cronBusy) await this.#cronSync(disk, vm);
		})().catch(e => { this.#cronPending = false; console.log(`[cron] ${e}`); }));
	}

	/** Read the crontab (and set the guest clock), then schedule the next run. */
	async #cronSync(disk: PagedDisk, vm: KernelInstance) {
		if (this.#cronBusy) return;
		this.#cronBusy = true;
		this.#cronRead = Date.now();
		try {
			const script = `date -u -s @${Math.round(Date.now() / 1000)} >/dev/null 2>&1; cat /etc/crontabs/root 2>/dev/null; echo "#@@periodic"; for d in 15min hourly daily weekly monthly; do [ -n "$(ls -A /etc/periodic/$d 2>/dev/null)" ] && echo $d; done; true`;
			const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", script], { user: "root", timeout: 10_000, signal: AbortSignal.timeout(20_000) }));
			const [tab, per = ""] = r.stdout.split("#@@periodic\n");
			const kv = this.ctx.storage.kv;
			kv.put("crontab", tab);
			kv.put("cronPeriodic", per.split("\n").map(x => x.trim()).filter(Boolean));
			await this.#cronSchedule();
		} catch (e) {
			console.log(`[cron] reading the crontab failed: ${e}`);
		} finally {
			this.#cronBusy = false;
		}
	}

	async #cronSchedule() {
		const kv = this.ctx.storage.kv;
		const { entries } = parseCrontab(kv.get<string>("crontab") ?? "", kv.get<string[]>("cronPeriodic") ?? []);
		const gap = Number(this.env.CRON_MIN_INTERVAL_S ?? 300) * 1000;
		// Cron pauses after CRON_MAX_UNATTENDED runs with no one using the machine; a visit resumes it.
		const paused = (kv.get<number>("cronUnattended") ?? 0) >= this.#cronMax;
		const next = entries.length && !paused ? nextRun(entries, Date.now(), (kv.get<number>("cronLastRun") ?? 0) + gap) : null;
		if (next) kv.put("cronNext", next);
		else kv.delete("cronNext");
		await this.#schedule();
	}

	/** One alarm serves both cron and the idle tidy: set it for whichever is due first. */
	async #schedule() {
		const kv = this.ctx.storage.kv;
		const at = Math.min(kv.get<{ at: number }>("cronNext")?.at ?? Infinity, kv.get<number>("tidyAt") ?? Infinity);
		const cur = await this.ctx.storage.getAlarm();
		if (at === Infinity) { if (cur !== null) await this.ctx.storage.deleteAlarm(); }
		else if (cur !== at) await this.ctx.storage.setAlarm(at);
	}

	get #tidyMs() { return Number(this.env.TIDY_AFTER_MIN ?? 60) * 60_000; }

	/**
	 * A machine nobody has used for TIDY_AFTER_MIN: fold its unsaved writes into R2, then drop its
	 * page cache (up to PCACHE_PAGES x 64 KiB of SQLite, every page of which is also in R2). The
	 * next boot refills it from the edge cache or R2. Cron, agent history and the id stay.
	 */
	async tidy(): Promise<{ machine?: string; skipped?: string; folded?: boolean; pcachePages?: number; bytesBefore: number; bytesAfter: number }> {
		const kv = this.ctx.storage.kv, sql = this.ctx.storage.sql;
		const bytesBefore = sql.databaseSize;
		const m = kv.get<string>("machine");
		if (!m) { kv.delete("tidyAt"); return { skipped: "no machine", bytesBefore, bytesAfter: bytesBefore }; }
		if (this.#guest || this.#sessions.size) {
			kv.put("tidyAt", Date.now() + this.#tidyMs);
			return { machine: m, skipped: "running", bytesBefore, bytesAfter: bytesBefore };
		}
		const disk = await this.#openDisk(m);
		const pcachePages = disk.info().pcachePages;
		const folded = disk.ovlBytes > 0 && !!(await disk.fold());
		disk.evictCache();
		kv.delete("tidyAt");
		return { machine: m, folded, pcachePages, bytesBefore, bytesAfter: sql.databaseSize };
	}

	get #cronMax() { return Number(this.env.CRON_MAX_UNATTENDED ?? 20); }

	/** A person used the machine: cron's unattended count starts again. */
	#visited() {
		const kv = this.ctx.storage.kv;
		kv.put("lastVisit", Date.now());
		if (kv.get<number>("cronUnattended")) kv.put("cronUnattended", 0);
	}

	#cronInfo() {
		const kv = this.ctx.storage.kv;
		const { entries, errors } = parseCrontab(kv.get<string>("crontab") ?? "", kv.get<string[]>("cronPeriodic") ?? []);
		const next = kv.get<{ at: number; cmds: string[] }>("cronNext") ?? null;
		const history = kv.get<{ at: number; cmd: string; code: number | null; ms: number }[]>("cronHistory") ?? [];
		const unattended = kv.get<number>("cronUnattended") ?? 0;
		return { jobs: entries.map(e => e.line), errors, next, history, unattended, max: this.#cronMax, paused: unattended >= this.#cronMax };
	}

	async alarm() {
		const kv = this.ctx.storage.kv;
		const m = kv.get<string>("machine"), next = kv.get<{ at: number; cmds: string[] }>("cronNext");
		if (m && next && Date.now() >= next.at - 2000) await this.#cron(m, next);
		const tidyAt = kv.get<number>("tidyAt");
		if (tidyAt && Date.now() >= tidyAt - 2000) {
			const t = await this.tidy();
			if (!t.skipped) console.log(`[tidy] ${t.machine}: ${t.pcachePages} cached pages dropped, ${t.bytesBefore} -> ${t.bytesAfter} bytes`);
		}
		await this.#schedule();
	}

	async #cron(m: string, next: { at: number; cmds: string[] }) {
		const kv = this.ctx.storage.kv;
		if ((kv.get<number>("cronUnattended") ?? 0) >= this.#cronMax) {
			console.log(`[cron] ${m}: ${this.#cronMax} runs with no visit; paused until someone uses the machine`);
			kv.delete("cronNext");
			return;
		}
		const wasRunning = !!this.#guest;
		this.#inCron = true;
		try {
			const { vm, disk } = await this.#ensure(m);
			const history = kv.get<{ at: number; cmd: string; code: number | null; ms: number }[]>("cronHistory") ?? [];
			for (const cmd of next.cmds) {
				const t0 = Date.now();
				// argv, not interpolation: $1 is the job, run by sh as cron would.
				const script = `date -u -s @${Math.round(Date.now() / 1000)} >/dev/null 2>&1; cd /root; echo "== $(date -u '+%Y-%m-%d %H:%M:%S UTC') $1" >> /var/log/cron.log; sh -c "$1" >> /var/log/cron.log 2>&1`;
				let code: number | null = null;
				try {
					const r = await this.#drive(disk, vm.exec("/bin/sh", ["-c", script, "sh", cmd], { user: "root", timeout: 10_000, signal: AbortSignal.timeout(120_000) }));
					code = r.exitCode;
				} catch (e) {
					console.log(`[cron] ${m}: ${cmd}: ${e}`);
				}
				history.push({ at: next.at, cmd, code, ms: Date.now() - t0 });
			}
			kv.put("cronHistory", history.slice(-20));
			kv.put("cronUnattended", (kv.get<number>("cronUnattended") ?? 0) + 1);
			kv.put("cronLastRun", next.at);
			await this.#cronSync(disk, vm); // the job may have changed the crontab
			this.#maybeFold();
		} finally {
			this.#inCron = false;
		}
		// Back to sleep if this alarm is what woke it.
		if (!wasRunning && !this.#sessions.size) await this.stop(m);
	}
}

/** A pty, read and written by the Worker that holds the browser's WebSocket. */
export class Session extends RpcTarget {
	#out: ReadableStreamDefaultReader<Uint8Array>;
	#pending?: Promise<ReadableStreamReadResult<Uint8Array>>;
	#closed = false;
	constructor(private pty: Pty, private drive: <T>(p: Promise<T>) => Promise<T>, private release: () => void, private afterIO: () => void) {
		super();
		this.#out = pty.output.getReader();
	}
	/** The next output, or null at the end. While it waits, this request fetches for the guest. */
	async read(): Promise<Uint8Array | null> {
		const pending = (this.#pending ??= this.#out.read());
		const r = await this.drive(pending);
		this.#pending = undefined;
		this.afterIO();
		return r.done ? null : r.value;
	}
	async write(data: string) {
		await this.drive(this.pty.write(data));
	}
	resize(cols: number, rows: number) {
		this.pty.resize(cols, rows);
	}
	async close() {
		if (this.#closed) return;
		this.#closed = true;
		this.release();
		await this.pty.close().catch(() => {});
	}
}
