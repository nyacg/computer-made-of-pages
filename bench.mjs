// node bench.mjs BASE_URL TOKEN [MACHINE] [MB]
// Runs the spike's scenarios against a deployed (or local) worker and prints a markdown report:
// first boot, writes, fold, rebuild from R2 alone, cold lazy reads per miss mode, warm reads, fork.
const [base, token, machine = `b${Date.now().toString(36)}`, mbArg = "64"] = process.argv.slice(2);
if (!base || !token) { console.error("usage: node bench.mjs BASE_URL TOKEN [MACHINE] [MB]"); process.exit(2); }
const MB = Number(mbArg);
const rows = [];

async function call(path, body) {
	for (let attempt = 1; ; attempt++) {
		try { return await call1(path, body); } catch (e) {
			// The client's network (not the worker): every step below is safe to repeat.
			if (attempt >= 3 || !(e instanceof TypeError)) throw e;
			console.error(`  (${path}: ${e.cause?.code ?? e.message}, retrying)`);
		}
	}
}
async function call1(path, body) {
	const t0 = performance.now();
	const res = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
	const text = await res.text();
	const wall = Math.round(performance.now() - t0);
	let json;
	try { json = JSON.parse(text); } catch { throw new Error(`${path}: ${res.status} ${text.slice(0, 300)}`); }
	if (json.error) throw new Error(`${path}: ${json.error}`);
	return { ...json, wall };
}
const exec = (m, cmd, timeout = 180_000) => call(`/exec?m=${m}&timeout=${timeout}`, cmd);
const admin = (what, q) => call(`/admin/${what}?${q}`);
function row(step, r, note = "") {
	const d = r.disk ?? {};
	rows.push({ step, wall: r.wall, guest: r.ms ?? "", boot: r.boot ? `${r.boot.ms} ms${r.boot.prefill ? ` (prefill ${r.boot.prefill.fetched} pages, ${r.boot.prefill.ms} ms)` : ""}` : "", miss: d.missReads ?? 0, chunks: d.chunks ?? 0, r2: d.r2Gets ?? 0, cache: d.cacheHits ?? 0, stall: r.timedOut ? "STALL" : "", note });
	console.error(`${step}: ${r.wall} ms ${r.timedOut ? "STALLED " : ""}${note}`);
}
const hashOf = out => out.trim().split(/\s+/)[0];

// 1. A new machine: base from R2 (prefill), boot, then a write of MB of random data.
await admin("mode", `m=${machine}&v=prefill`);
let r = await exec(machine, "uname -m; cat /etc/alpine-release");
row("first boot + uname (prefill)", r, r.stdout.trim().replace(/\n/g, " "));
// In 8 MiB requests: the guest's CPU all counts against the request driving it.
let wrote = { wall: 0, ms: 0, disk: { writeBytes: 0 } };
for (let at = 0; at < MB; at += 8) {
	const n = Math.min(8, MB - at);
	r = await exec(machine, `mkdir -p /data/big && dd if=/dev/urandom of=/data/big/r bs=1M seek=${at} count=${n} conv=notrunc 2>/dev/null && sync`);
	if (r.code !== 0) throw new Error(`write failed: ${r.stderr}`);
	wrote = { wall: wrote.wall + r.wall, ms: wrote.ms + r.ms, disk: { writeBytes: wrote.disk.writeBytes + (r.disk.writeBytes ?? 0) } };
}
row(`write ${MB} MiB (dd urandom, sync, ${Math.ceil(MB / 8)} requests)`, wrote, `overlay +${Math.round(wrote.disk.writeBytes / 1048576)} MiB`);
r = await exec(machine, "sha256sum /data/big/r");
const hash = hashOf(r.stdout);
row(`sha256sum ${MB} MiB (emulated CPU, page cache warm)`, r);
r = await admin("fold", `m=${machine}`);
rows.push({ step: "fold to R2", wall: r.wall, guest: r.ms, note: `${r.blocks} blocks -> ${r.uploaded} pages, ${(r.bytes / 1048576).toFixed(1)} MiB, gen ${r.gen}` });

const coldRead0 = `echo 3 > /proc/sys/vm/drop_caches; dd if=/data/big/r of=/dev/null bs=1M 2>&1 | tail -1`;

// 2. Durability: drop every byte of the object's state, rebuild from the head in R2.
r = await admin("reset", `m=${machine}`);
rows.push({ step: "checkpoint + wipe object", wall: r.wall, note: `head g${r.head.gen}` });
r = await exec(machine, "sha256sum /data/big/r");
row("boot from R2 head + sha256 (prefill)", r, hashOf(r.stdout) === hash ? "hash matches" : `HASH MISMATCH ${r.stdout}`);
r = await exec(machine, coldRead0);
row(`warm read ${MB} MiB (object cache, guest cache dropped)`, r, r.stdout.trim().split(",").slice(-1)[0]);

// 3. Lazy reads: no prefill, object cache evicted, guest page cache dropped. Read #1 also
// bypasses the edge cache (straight from R2); #2 and #3 find the chunks in the edge cache.
// dd to /dev/null runs in the kernel (native wasm); sha256sum would measure the emulated CPU.
const coldRead = `echo 3 > /proc/sys/vm/drop_caches; dd if=/data/big/r of=/dev/null bs=1M 2>&1 | tail -1`;
for (const mode of ["pump", "direct"]) {
	await admin("stop", `m=${machine}`);
	await admin("mode", `m=${machine}&v=${mode}`);
	await admin("evict", `m=${machine}&edge`);
	r = await exec(machine, "true", 60_000);
	row(`cold boot (${mode}, from R2)`, r);
	for (let i = 1; i <= 3; i++) {
		await admin("evict", `m=${machine}${i === 1 ? "&edge" : ""}`);
		r = await exec(machine, coldRead, 90_000);
		row(`cold read ${MB} MiB #${i} (${mode}, ${i === 1 ? "R2" : "edge cache"})`, r, r.timedOut ? `pending misses ${r.pendingMisses}` : r.stdout.trim().split(",").slice(-1)[0]);
		if (r.timedOut) break;
	}
	if (!r.timedOut) {
		r = await exec(machine, "sha256sum /data/big/r");
		row(`verify (${mode})`, r, hashOf(r.stdout) === hash ? "hash matches" : "HASH MISMATCH");
	}
}

// 4. Fork: the new machine shares every generation; only the map is copied.
const fork = `${machine}-fork`;
await admin("mode", `m=${machine}&v=prefill`);
r = await admin("fork", `from=${machine}&to=${fork}`);
rows.push({ step: "fork", wall: r.wall, note: `${fork} at g${r.head.gen}` });
r = await exec(fork, "sha256sum /data/big/r; echo forked > /data/big/r; sha256sum /data/big/r");
row("fork boots, reads, diverges", r, hashOf(r.stdout) === hash ? "inherited hash matches" : "HASH MISMATCH");
await admin("stop", `m=${fork}`); // one kernel per isolate, and the two objects may share one
r = await exec(machine, "sha256sum /data/big/r");
row("original unchanged", r, hashOf(r.stdout) === hash ? "hash matches" : "HASH MISMATCH");
await admin("stop", `m=${machine}`);

const cols = ["step", "wall", "guest", "boot", "miss", "chunks", "r2", "cache", "stall", "note"];
console.log(`machine \`${machine}\`, ${MB} MiB, ${new Date().toISOString()}\n`);
console.log(`| ${cols.join(" | ")} |\n|${cols.map(() => "---").join("|")}|`);
for (const x of rows) console.log(`| ${cols.map(c => x[c] ?? "").join(" | ")} |`);
