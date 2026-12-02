// node --import tsx --test paged-disk.test.ts
// The disk against a reference byte array: random reads and writes (unaligned, multi-view,
// multi-page), interleaved with folds, cache evictions, reopening the object, rebuilding it from
// its R2 head alone, and forks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { BLOCK, PAGE, PART_BYTES, PagedDisk, forkHead, readHead, uploadBase, type Bucket, type MissMode, type Storage } from "./paged-disk.ts";

function sqliteStorage(): Storage {
	const db = new DatabaseSync(":memory:");
	const conv = (args: unknown[]) => args.map(a => (a instanceof Uint8Array ? new Uint8Array(a) : a)) as (null | number | string | Uint8Array)[];
	return {
		sql: {
			exec<T>(query: string, ...args: unknown[]) {
				const stmt = db.prepare(query);
				const returns = /^\s*select/i.test(query) || /returning/i.test(query);
				const rows = (returns ? stmt.all(...conv(args)) : (stmt.run(...conv(args)), [])) as T[];
				return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`); return rows[0]; } };
			},
		},
		transactionSync<T>(fn: () => T): T {
			db.exec("BEGIN");
			try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
		},
	};
}

function memBucket() {
	const objects = new Map<string, Uint8Array>();
	const stats = { gets: 0, puts: 0 };
	const bucket: Bucket = {
		async get(key, opts) {
			const o = objects.get(key);
			if (!o) return null;
			stats.gets++;
			const r = opts?.range;
			if (r && r.offset + r.length > o.length) throw new Error(`range past the end of ${key}`);
			const bytes = r ? o.slice(r.offset, r.offset + r.length) : o.slice();
			return { arrayBuffer: async () => bytes.buffer };
		},
		async put(key, body) {
			stats.puts++;
			objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body instanceof ArrayBuffer ? body : body.slice()));
		},
	};
	return { bucket, objects, stats };
}

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
	let s = seed >>> 0;
	return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const SIZE = 64 * 1024 * 1024; // 1024 pages, 16 parts

async function makeBase(bucket: Bucket, rand: () => number) {
	const ref = new Uint8Array(SIZE);
	const blocks: [number, Uint8Array][] = [];
	for (const part of [0, 3, 7]) {
		for (let b = 0; b < PART_BYTES / BLOCK; b += 1 + Math.floor(rand() * 6)) {
			const index = part * (PART_BYTES / BLOCK) + b;
			const data = new Uint8Array(BLOCK);
			for (let i = 0; i < BLOCK; i += 97) data[i] = 1 + Math.floor(rand() * 255);
			ref.set(data, index * BLOCK);
			blocks.push([index, data]);
		}
	}
	const base = await uploadBase(bucket, "test", SIZE, blocks);
	assert.deepEqual(base.parts, [0, 3, 7]);
	return { base, ref };
}

/** The guest's view: one or more scatter/gather views over [off, off+len). */
function splitViews(buf: Uint8Array, rand: () => number) {
	const views: Uint8Array[] = [];
	let at = 0;
	while (at < buf.length) {
		const n = rand() < 0.5 ? buf.length - at : Math.max(1, Math.floor(rand() * (buf.length - at)));
		views.push(buf.subarray(at, at + n));
		at += n;
	}
	return views;
}

async function io(disk: PagedDisk, op: "read" | "write", off: number, buf: Uint8Array, rand: () => number) {
	const views = splitViews(buf, rand);
	const r = op === "read" ? disk.read(off, views) : disk.write(off, views);
	// In pump mode a miss waits for a live request; drive() plays that request here.
	if (r instanceof Promise) await disk.drive(r);
}

async function check(disk: PagedDisk, ref: Uint8Array, rand: () => number, label: string) {
	for (let i = 0; i < 40; i++) {
		const off = Math.floor(rand() * (SIZE - 300_000));
		const len = 1 + Math.floor(rand() * 300_000);
		const got = new Uint8Array(len);
		await io(disk, "read", off, got, rand);
		assert.ok(Buffer.from(got).equals(Buffer.from(ref.subarray(off, off + len))), `${label}: read ${off}+${len} differs`);
	}
}

for (const mode of ["direct", "pump"] as MissMode[]) {
	test(`random I/O with folds, evictions, reopen and restore (${mode})`, async () => {
		const rand = rng(mode === "direct" ? 1 : 2);
		const { bucket, stats } = memBucket();
		const { base, ref } = await makeBase(bucket, rand);
		let storage = sqliteStorage();
		const open = () => PagedDisk.open({ storage, bucket, machine: "a", base, missMode: mode, ramPages: 8, pcachePages: 64 });
		let disk = await open();
		await check(disk, ref, rand, "fresh");
		for (let round = 0; round < 12; round++) {
			for (let i = 0; i < 60; i++) {
				const aligned = rand() < 0.8;
				const off = aligned ? Math.floor(rand() * (SIZE / BLOCK - 64)) * BLOCK : Math.floor(rand() * (SIZE - 200_000));
				const len = aligned ? BLOCK * (1 + Math.floor(rand() * 48)) : 1 + Math.floor(rand() * 200_000);
				const data = new Uint8Array(len);
				if (rand() < 0.85) for (let j = 0; j < len; j += 13) data[j] = Math.floor(rand() * 256); // else zeros
				ref.set(data, off);
				await io(disk, "write", off, data, rand);
			}
			await check(disk, ref, rand, `round ${round}`);
			const r = rand();
			if (r < 0.5) {
				const f = await disk.fold();
				assert.ok(f, "fold had work");
				assert.equal(disk.info().ovlBlocks, 0);
			}
			if (rand() < 0.3) disk.evictCache();
			if (rand() < 0.3) disk = await open(); // same object, restarted
			await check(disk, ref, rand, `round ${round} after maintenance`);
		}
		// Rebuild from R2 alone: fold, then a brand new object.
		await disk.fold();
		storage = sqliteStorage();
		disk = await open();
		assert.equal(disk.info().ovlBlocks, 0);
		await check(disk, ref, rand, "restored from head");
		assert.ok(stats.gets > 0);
	});
}

test("fork shares generations and diverges", async () => {
	const rand = rng(3);
	const { bucket, objects } = memBucket();
	const { base, ref } = await makeBase(bucket, rand);
	const a = await PagedDisk.open({ storage: sqliteStorage(), bucket, machine: "a", base, missMode: "direct" });
	const w = async (d: PagedDisk, r: Uint8Array, off: number, fill: number) => {
		const data = new Uint8Array(BLOCK * 20).fill(fill);
		r.set(data, off);
		await io(d, "write", off, data, rand);
	};
	await w(a, ref, PAGE * 5 + BLOCK * 3, 7);
	await a.fold();
	const layerObjects = [...objects.keys()].filter(k => k.startsWith("vm/layer/")).length;
	await forkHead(bucket, "a", "b");
	assert.equal([...objects.keys()].filter(k => k.startsWith("vm/layer/")).length, layerObjects, "fork copies no layer data");
	const b = await PagedDisk.open({ storage: sqliteStorage(), bucket, machine: "b", base, missMode: "direct" });
	const refA = ref, refB = ref.slice();
	await w(a, refA, PAGE * 9, 1);
	await w(b, refB, PAGE * 9, 2);
	await b.fold();
	await check(a, refA, rand, "a after fork");
	await check(b, refB, rand, "b after fork");
	assert.equal((await readHead(bucket, "b"))!.gens.length, 2);
	await assert.rejects(forkHead(bucket, "a", "b"), /already exists/);
});

test("prefill makes every read synchronous", async () => {
	const rand = rng(4);
	const { bucket } = memBucket();
	const { base, ref } = await makeBase(bucket, rand);
	const disk = await PagedDisk.open({ storage: sqliteStorage(), bucket, machine: "p", base, missMode: "prefill", pcachePages: 4096, ramPages: 8 });
	const r = await disk.prefill();
	assert.equal(r.pages, base.pages!.length);
	assert.ok(r.pages > 0 && r.pages <= 3 * 64);
	for (let i = 0; i < 200; i++) {
		const off = Math.floor(rand() * (SIZE - 70_000));
		const got = new Uint8Array(1 + Math.floor(rand() * 70_000));
		assert.equal(disk.read(off, [got]), undefined, "read was synchronous");
		assert.ok(Buffer.from(got).equals(Buffer.from(ref.subarray(off, off + got.length))));
	}
	assert.equal(disk.stats.missReads, 0);
	const small = await PagedDisk.open({ storage: sqliteStorage(), bucket, machine: "q", base, missMode: "prefill", pcachePages: 10 });
	await assert.rejects(small.prefill(), /more than the 10-page cache/);
});

test("a fold keeps a block rewritten while it uploads", async () => {
	const rand = rng(5);
	const { bucket } = memBucket();
	const { base, ref } = await makeBase(bucket, rand);
	const slow: Bucket = { get: bucket.get, put: async (k, b) => { await new Promise(r => setTimeout(r, 20)); return bucket.put(k, b); } };
	const disk = await PagedDisk.open({ storage: sqliteStorage(), bucket: slow, machine: "c", base, missMode: "direct" });
	const one = new Uint8Array(BLOCK).fill(1), two = new Uint8Array(BLOCK).fill(2);
	await io(disk, "write", 0, one, rand);
	const folding = disk.fold();
	await new Promise(r => setTimeout(r, 5));
	await io(disk, "write", 0, two, rand); // lands mid-fold
	await folding;
	assert.equal(disk.info().ovlBlocks, 1, "the newer write stays in the overlay");
	ref.set(two, 0);
	await check(disk, ref, rand, "after racing fold");
	await disk.fold();
	assert.equal(disk.info().ovlBlocks, 0);
	await check(disk, ref, rand, "after second fold");
});

test("a live fork is one point in time and leaves the original alone", async () => {
	const rand = rng(6);
	const { bucket } = memBucket();
	const { base, ref } = await makeBase(bucket, rand);
	const storageA = sqliteStorage();
	const a = await PagedDisk.open({ storage: storageA, bucket, machine: "live", base, missMode: "direct", ramPages: 8, pcachePages: 64 });
	const write = async (r: Uint8Array, off: number, len: number) => {
		const data = new Uint8Array(len);
		for (let j = 0; j < len; j += 7) data[j] = Math.floor(rand() * 256);
		r.set(data, off);
		await io(a, "write", off, data, rand);
	};
	// some folded history, then unsaved writes (aligned and not, some over base pages)
	for (let i = 0; i < 20; i++) await write(ref, Math.floor(rand() * (SIZE / BLOCK - 40)) * BLOCK, BLOCK * (1 + Math.floor(rand() * 30)));
	await a.fold();
	for (let i = 0; i < 20; i++) await write(ref, Math.floor(rand() * (SIZE - 100_000)), 1 + Math.floor(rand() * 90_000));
	const unsaved = a.info().ovlBlocks;
	assert.ok(unsaved > 0);
	const atFork = ref.slice();
	const forking = a.forkTo("child");
	// a write issued right after the call, before anything was awaited, is not in the fork
	const late = new Uint8Array(BLOCK).fill(0xab);
	ref.set(late, 0);
	a.write(0, [late]);
	// the original keeps writing while the fork uploads
	for (let i = 0; i < 10; i++) await write(ref, Math.floor(rand() * (SIZE / BLOCK - 40)) * BLOCK, BLOCK * 8);
	await forking;
	assert.equal(a.info().ovlBlocks >= unsaved, true, "the original was not folded");
	const child = await PagedDisk.open({ storage: sqliteStorage(), bucket, machine: "child", base, missMode: "direct", ramPages: 8, pcachePages: 64 });
	await check(child, atFork, rand, "child is the original at the fork");
	const first = new Uint8Array(BLOCK);
	await io(child, "read", 0, first, rand);
	assert.ok(Buffer.from(first).equals(Buffer.from(atFork.subarray(0, BLOCK))), "the write after the call is not in the fork");
	await check(a, ref, rand, "original kept its later writes");
	const reopened = await PagedDisk.open({ storage: storageA, bucket, machine: "live", base, missMode: "direct" });
	await check(reopened, ref, rand, "original reopened");
	await assert.rejects(a.forkTo("child"), /already exists/);
});

test("zeros over a hole cost nothing; zeros over data are kept", async () => {
	const rand = rng(7);
	const { bucket } = memBucket();
	const { base, ref } = await makeBase(bucket, rand);
	const disk = await PagedDisk.open({ storage: sqliteStorage(), bucket, machine: "z", base, missMode: "direct" });
	const holeOff = 10 * PART_BYTES; // part 10 has no data in the base
	await io(disk, "write", holeOff, new Uint8Array(BLOCK * 64), rand);
	assert.equal(disk.info().ovlBlocks, 0, "zeros over a hole wrote nothing");
	await io(disk, "write", 0, new Uint8Array(BLOCK * 4), rand); // part 0 has data: zeros must stick
	ref.fill(0, 0, BLOCK * 4);
	assert.equal(disk.info().ovlBlocks, 4);
	const one = new Uint8Array(BLOCK).fill(9); await io(disk, "write", holeOff, one, rand); ref.set(one, holeOff);
	await io(disk, "write", holeOff, new Uint8Array(BLOCK), rand); ref.fill(0, holeOff, holeOff + BLOCK); // zeros over a written block
	await check(disk, ref, rand, "after zero writes");
	const back = new Uint8Array(BLOCK); await io(disk, "read", holeOff, back, rand);
	assert.ok(back.every(b => b === 0), "a written block zeroed again reads as zeros");
});

test("swarm replies parse: dividers in either order, stray fences and tool-call tags dropped", async () => {
	const { parseSite } = await import("./site-parse.ts");
	const a = parseSite("=== theme.css ===\n```css\nbody{color:red}\n```\n</｜DSML｜ parameter>\n=== content.md ===\n# Hi\n\nthere\n");
	assert.deepEqual(a, { css: "body{color:red}", md: "# Hi\n\nthere" });
	assert.deepEqual(parseSite("=== content.md ===\n# md first\n=== theme.css ===\nb{x:y}"), { md: "# md first", css: "b{x:y}" });
	assert.deepEqual(parseSite("```markdown\n# only markdown\n```"), {});
});

test("cron: parse and find the next run (UTC)", async () => {
	const { parseCrontab, nextRun, nextFor } = await import("./cron.ts");
	const stock = "*/15\t*\t*\t*\t*\trun-parts /etc/periodic/15min\n0\t*\t*\t*\t*\trun-parts /etc/periodic/hourly\n";
	assert.equal(parseCrontab(stock).entries.length, 0, "stock lines for empty /etc/periodic folders are skipped");
	assert.equal(parseCrontab(stock, ["hourly"]).entries.length, 1);
	const { entries, errors } = parseCrontab("# c\nSHELL=/bin/sh\n*/5 * * * * echo a\n30 2 * * mon-fri echo b\n@daily echo c\n@reboot echo d\n61 * * * * bad\n");
	assert.equal(entries.length, 3); assert.equal(errors.length, 1);
	const t = Date.UTC(2026, 11, 2, 6, 3, 20); // Wed 2026-12-02 06:03:20 UTC
	assert.equal(new Date(nextFor(entries[0], t)!).toISOString(), "2026-12-02T06:05:00.000Z");
	assert.equal(new Date(nextFor(entries[1], t)!).toISOString(), "2026-12-03T02:30:00.000Z");
	assert.equal(new Date(nextFor(entries[2], t)!).toISOString(), "2026-12-03T00:00:00.000Z");
	assert.equal(new Date(nextFor(entries[1], Date.UTC(2026, 11, 4, 3))!).toISOString(), "2026-12-07T02:30:00.000Z", "Friday -> Monday");
	const n = nextRun(entries, t)!;
	assert.deepEqual([new Date(n.at).toISOString(), n.cmds], ["2026-12-02T06:05:00.000Z", ["echo a"]]);
	// a minimum interval pushes the run out to the first due minute after it
	assert.equal(new Date(nextRun(entries, t, Date.UTC(2026, 11, 2, 6, 8))!.at).toISOString(), "2026-12-02T06:10:00.000Z");
	// both day fields restricted: either matches (the 1st, or any Sunday)
	const [e] = parseCrontab("0 0 1 * sun x").entries;
	assert.equal(new Date(nextFor(e, t)!).toISOString(), "2026-12-06T00:00:00.000Z");
	assert.equal(new Date(nextFor(parseCrontab("0 0 29 2 * leap").entries[0], t)!).toISOString(), "2028-02-29T00:00:00.000Z");
});
