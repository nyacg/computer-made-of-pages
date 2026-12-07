// pagedb-vm-disk: a Linux machine per name, its disk in R2.
//
// Public, no auth: the machine's id is its only key (20 random [a-z0-9], ~103 bits).
//   GET  /                        landing page
//   GET  /new                     mint a random id, redirect to /m/ID
//   GET  /m/ID                    browser terminal
//   GET  /m/ID/ws                 the terminal's WebSocket (a root shell on a pty)
//   GET  /m/ID/info               disk state for the status bar
//   POST /m/ID/save               fold the overlay into R2 now
//   POST /m/ID/fork               a new machine from ID's disk as of now; ID keeps running: {id}
//
// Admin (ADMIN_TOKEN: Authorization: Bearer, or ?token= for the browser), for bench.mjs:
//   GET  /console?m=NAME&token=T  browser terminal for any machine name
//   GET  /ws?m=NAME&token=T       its WebSocket
//   POST /exec?m=NAME             body: a shell command; JSON {stdout, stderr, code, ms, boot?, disk}
//   GET  /admin/info?m=           disk and VM state
//   POST /admin/{fold,evict,stop,checkpoint,reset}?m=   (evict&edge also bypasses the edge cache)
//   POST /admin/mode?m=&v=prefill|pump|direct
//   POST /admin/fork?from=&to=    checkpoint `from`, then point `to` at the same R2 data
import { forkHead, type MissMode } from "./paged-disk";
import { Vm, type Env } from "./vm";
import { peekLimits, takeMachine, takeSwarm } from "./limits";
import type { Swarm } from "./swarm";

export { Vm, Session } from "./vm";
export { Limits } from "./limits";
export { Swarm } from "./swarm";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v, null, 2), { status, headers: { "content-type": "application/json" } });
const MACHINE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PUBLIC_ID = /^[a-z0-9]{20}$/;
// Pre-built machines (made once by hand: boot tpl-NAME, install, /admin/checkpoint). Frozen.
const TEMPLATES = ["python", "site", "workerd"];

function newId(): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return [...bytes].map(b => alphabet[b % 36]).join("");
}

function machineParam(url: URL, name = "m"): string {
	const m = url.searchParams.get(name) ?? "";
	if (!MACHINE.test(m)) throw new HttpError(400, `?${name}= must match ${MACHINE}`);
	return m;
}

// A reset object (memory or storage timeout) comes back fresh; its state is in SQLite and R2.
// Rebooting a machine soon after it stopped can briefly hold two guests in one isolate.
async function retry<T>(fn: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try { return await fn(); } catch (e) {
			// Not a CPU-limit reset: that is a guest that spun (see README), and would spin again.
			if (attempt >= 3 || !/exceeded its memory limit|storage operation exceeded timeout|object was reset/.test(String((e as Error)?.message))) throw e;
			console.log(`[retry] ${(e as Error).message}`);
		}
	}
}

const previews = new Map<string, string>();
async function previewTarget(env: Env, pid: string): Promise<string | null> {
	let id = previews.get(pid);
	if (!id) {
		const o = await env.BUCKET.get(`vm/preview/${pid}`);
		if (!o) return null;
		id = await o.text();
		previews.set(pid, id);
	}
	return id;
}

const clientIp = (r: Request) => r.headers.get("cf-connecting-ip") ?? "unknown";

const page = (title: string, body: string, status: number) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0f12;color:#d6d3c4;font:15px/1.6 ui-monospace,Menlo,monospace">
<div style="max-width:560px;padding:32px"><h1 style="font-size:22px;margin:0 0 10px"><span style="color:#ffb454">▚</span> ${title}</h1><p style="color:#9aa0a8">${body}</p><p><a style="color:#ffb454" href="/">← a computer made of pages</a></p></div></body>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const limited = (why: string) => page("slow down a little", why, 429);
const notFound = () => page("no such computer", "This link doesn't open a computer. Check you copied all 20 characters, or boot a new one.", 404);

class HttpError extends Error {
	constructor(public status: number, message: string) { super(message); }
}

function authorized(request: Request, url: URL, env: Env) {
	if (!env.ADMIN_TOKEN) return false;
	const given = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? url.searchParams.get("token");
	return given === env.ADMIN_TOKEN;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		try {
			const vm = (m: string) => env.VM.getByName(m) as unknown as DurableObjectStub<Vm>;
			const page = (name: string) => env.ASSETS.fetch(new URL(`/${name}`, url));
			if (url.pathname === "/") return page("landing.html");
			if (url.pathname === "/compare.json") return page("compare.json");
			// Swarms: /swarm (the page), POST /swarm/new {brief}, /swarm/RUN (the page), /swarm/RUN/state
			if (url.pathname === "/swarm" || /^\/swarm\/[a-z0-9]{16}$/.test(url.pathname)) return page("swarm.html");
			if (url.pathname === "/swarm/new" && request.method === "POST") {
				const brief = String(((await request.json().catch(() => ({}))) as { brief?: string }).brief ?? "").trim().slice(0, 300);
				if (brief.length < 4) throw new HttpError(400, "describe the website in a few words");
				const no = authorized(request, url, env) ? null : await takeSwarm(env, clientIp(request));
				if (no) throw new HttpError(429, no);
				const run = newId().slice(0, 16);
				await (env.SWARM.getByName(run) as unknown as DurableObjectStub<Swarm>).start(run, brief, 6);
				return json({ run });
			}
			const sw = url.pathname.match(/^\/swarm\/([a-z0-9]{16})\/state$/);
			if (sw) {
				const st = await (env.SWARM.getByName(sw[1]) as unknown as DurableObjectStub<Swarm>).state();
				if (!st) return json({ error: "no such swarm" }, 404);
				return json({ ...st, nodes: st.nodes.map(({ md, css, ...n }) => n) });
			}
			// ?run=CMD rides along: the terminal types it once the machine is up.
			if (url.pathname === "/new") {
				const no = await takeMachine(env, clientIp(request));
				if (no) return limited(no);
				const id = newId();
				// ?tpl=python: start as a copy of a pre-built machine (a fork of its head: no data copied).
				const tpl = url.searchParams.get("tpl");
				if (tpl) {
					if (!TEMPLATES.includes(tpl)) throw new HttpError(404, `no template ${tpl}; there is ${TEMPLATES.join(", ")}`);
					await forkHead(env.BUCKET, `tpl-${tpl}`, id);
				}
				await vm(id).mint(id);
				const rest = new URLSearchParams(url.search); rest.delete("tpl");
				return Response.redirect(new URL(`/m/${id}${rest.size ? "?" + rest : ""}`, url).toString(), 302);
			}
			// Preview: /p/PID/... is the site a machine serves on port 8080. PID maps to the machine in R2.
			const pv = url.pathname.match(/^\/p\/([0-9a-f]{20})(\/.*)?$/);
			if (pv) {
				if (!pv[2]) return Response.redirect(new URL(`/p/${pv[1]}/${url.search}`, url).toString(), 301);
				const id = await previewTarget(env, pv[1]);
				if (!id) return notFound();
				const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
				const r = await retry(() => vm(id).proxy(id, pv[2] + url.search, request.method, [...request.headers].filter(([k]) => !/^(cf-|x-forwarded-|x-real-ip$|cdn-loop$|host$|connection$|keep-alive$|upgrade$|te$|transfer-encoding$|content-length$|accept-encoding$)/i.test(k)) as [string, string][], body));
				const h = new Headers(r.headers); h.set("x-served-by", "a computer made of pages"); h.set("cache-control", "no-store");
				return new Response(r.body, { status: r.status, headers: h });
			}
			const pub = url.pathname.match(/^\/m\/([^/]+)(?:\/(ws|info|save|fork|preview))?$/);
			if (pub) {
				const id = pub[1];
				if (!PUBLIC_ID.test(id) || !(await vm(id).known(id))) return notFound();
				switch (pub[2]) {
					case undefined: return page("terminal.html");
					case "ws": return terminal(request, vm(id), id, url, ctx);
					case "info": {
						const i = await vm(id).info(id);
						return json({ cron: { jobs: i.cron.jobs, next: i.cron.next?.at ?? null, runs: i.cron.history.length, unattended: i.cron.unattended, max: i.cron.max, paused: i.cron.paused }, running: i.running, sessions: i.sessions, boot: i.boot, sizeBytes: i.sizeBytes, ovlBytes: i.ovlBytes, mappedPages: i.mappedPages, gens: i.gens, pcachePages: i.pcachePages, pcacheLimit: i.pcacheLimit, missMode: i.missMode, r2Gets: i.stats.r2Gets, cacheHits: i.stats.cacheHits });
					}
					case "preview": {
						const pid = await vm(id).previewId(id);
						return json({ url: new URL(`/p/${pid}/`, url).toString() });
					}
					case "save": {
						if (request.method !== "POST") throw new HttpError(405, "POST");
						const f = await vm(id).fold(id);
						return json(f ? { gen: f.gen, pages: f.pages, bytes: f.bytes, ms: f.ms } : { gen: null, note: "nothing to save" });
					}
					case "fork": {
						if (request.method !== "POST") throw new HttpError(405, "POST");
						// A live fork: the original keeps running; the copy boots in its own object.
						const no = await takeMachine(env, clientIp(request));
						if (no) throw new HttpError(429, no);
						const to = newId();
						await vm(to).mint(to);
						const r = await vm(id).fork(id, to);
						return json({ id: to, ms: r.ms, running: r.running });
					}
				}
			}
			if (!authorized(request, url, env)) return new Response("unauthorized\n", { status: 401 });
			switch (url.pathname) {
				// html_handling is off (wrangler.jsonc): otherwise assets redirects and drops ?token=.
				case "/console": return page("terminal.html");
				case "/ws": return terminal(request, vm(machineParam(url)), machineParam(url), url, ctx);
				case "/exec": {
					if (request.method !== "POST") throw new HttpError(405, "POST a command");
					const m = machineParam(url);
					const cmd = await request.text();
					return json(await retry(() => vm(m).exec(m, cmd, Number(url.searchParams.get("timeout") ?? 120_000))));
				}
				case "/admin/info": { const m = machineParam(url); return json(await vm(m).info(m)); }
				case "/admin/limits": return json(await peekLimits(env));
				case "/admin/fold": { const m = machineParam(url); return json(await vm(m).fold(m)); }
				case "/admin/evict": { const m = machineParam(url); return json(await vm(m).evict(m, url.searchParams.has("edge"))); }
				// ?id= is the object's hex id (from the Cloudflare API's object list): tidies machines whose names aren't known.
				case "/admin/tidy": {
					const id = url.searchParams.get("id");
					const stub = (id ? env.VM.get(env.VM.idFromString(id)) : env.VM.getByName(machineParam(url))) as unknown as DurableObjectStub<Vm>;
					return json(await stub.tidy());
				}
				case "/admin/stop": { const m = machineParam(url); return json(await vm(m).stop(m)); }
				case "/admin/checkpoint": { const m = machineParam(url); return json(await vm(m).checkpoint(m)); }
				case "/admin/reset": { const m = machineParam(url); return json(await vm(m).reset(m)); }
				case "/admin/mode": { const m = machineParam(url); return json(await vm(m).setMode(m, url.searchParams.get("v") as MissMode)); }
				case "/admin/fork": {
					const from = machineParam(url, "from"), to = machineParam(url, "to");
					const checkpoint = await vm(from).checkpoint(from);
					const head = await forkHead(env.BUCKET, from, to);
					return json({ from: checkpoint.head.gen, to, head });
				}
			}
			return new Response("not found\n", { status: 404 });
		} catch (e) {
			const status = e instanceof HttpError ? e.status : 500;
			return json({ error: String((e as Error)?.message ?? e) }, status);
		}
	},
} satisfies ExportedHandler<Env>;

/** Bridge a browser WebSocket to a pty session in the machine's object. */
async function terminal(request: Request, stub: DurableObjectStub<Vm>, m: string, url: URL, ctx: ExecutionContext): Promise<Response> {
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "expected a WebSocket");
	const [client, server] = Object.values(new WebSocketPair());
	server.accept();
	const cols = Number(url.searchParams.get("cols") ?? 100), rows = Number(url.searchParams.get("rows") ?? 30);
	ctx.waitUntil((async () => {
		let session: Awaited<ReturnType<typeof stub.open>> | undefined;
		try {
			server.send(JSON.stringify({ status: "booting…" }));
			const t0 = Date.now();
			session = await stub.open(m, cols, rows);
			server.send(JSON.stringify({ status: `ready (${Date.now() - t0} ms)` }));
			const s = session;
			server.addEventListener("message", ev => {
				const msg = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
				if (msg.startsWith("\x00resize:")) {
					const [c, r] = msg.slice(8).split("x").map(Number);
					void s.resize(c, r);
				} else void s.write(msg);
			});
			server.addEventListener("close", () => void s.close());
			// This loop is the live request that keeps the guest moving (and fetches its disk misses).
			for (;;) {
				const out = await s.read();
				if (out === null) break;
				server.send(out);
			}
			server.close(1000, "session ended");
		} catch (e) {
			try { server.send(JSON.stringify({ error: String((e as Error)?.message ?? e) })); server.close(1011, "error"); } catch {}
		} finally {
			await session?.close().catch(() => {});
		}
	})());
	return new Response(null, { status: 101, webSocket: client });
}
