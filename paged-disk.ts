// A Linux block device whose durable home is R2, laid out like pagedb:
//
//   base   immutable image in R2: 4 MiB parts of 64 KiB pages (vm/base/<id>/part-NNNNNN)
//   layers append-only fold generations in R2, packed pages (vm/layer/<machine>/g<gen>/part-NNNNNN)
//   map    page -> (gen, slot) for every folded page; absent = base page
//   ovl    dirty 4 KiB blocks in the object's SQLite, one transaction per guest write
//   cache  RAM LRU of 64 KiB pages, then a bounded SQLite page cache (FIFO), then the Cache API, then R2
//
// A fold uploads the pages the overlay touches as a new generation and repoints the map, so
// writes leave the object; the map itself is published to R2 as the machine's head. The object
// is then only a cache: a machine can be rebuilt (or forked) from its head alone.
//
// No unkernel imports here, so the node tests can run this file directly.

import type { BlockDevice } from "unkernel/web";

export const BLOCK = 4096;
export const PAGE = 64 * 1024;
export const BLOCKS_PER_PAGE = PAGE / BLOCK; // 16
export const PAGES_PER_PART = 64; // 4 MiB parts
export const CHUNK_PAGES = 16; // 1 MiB fetches: R2 latency is flat up to ~1 MiB (bench/results/s0a-r2-tiers.md)
export const PART_BYTES = PAGE * PAGES_PER_PART;
const CHUNK_BYTES = PAGE * CHUNK_PAGES;
const F_FLUSH = 2;
const ZERO_PAGE = new Uint8Array(PAGE);
const ZERO_BLOCK = new Uint8Array(BLOCK);
const EMPTY = new Uint8Array(0);

// ---- host interfaces (the DO's storage and R2, or fakes in tests) ----

export interface SqlCursor<T> { toArray(): T[]; one(): T }
export interface Sql { exec<T = Record<string, unknown>>(query: string, ...args: unknown[]): SqlCursor<T> }
export interface Storage { sql: Sql; transactionSync<T>(fn: () => T): T }
export interface Bucket {
	get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
	put(key: string, body: Uint8Array | ArrayBuffer | string): Promise<unknown>;
}
export interface ChunkCache {
	match(url: string): Promise<Response | undefined>;
	put(url: string, response: Response): Promise<void>;
}

export interface BaseManifest {
	baseId: string;
	size: number;
	pageSize: number;
	pagesPerPart: number;
	/** Part numbers that hold any non-zero byte; the rest read as zeros and are never fetched. */
	parts: number[];
	/** Page numbers that hold any non-zero byte (finer than parts: a fresh ext4 is mostly holes). */
	pages?: number[];
}

/** A fold generation: its parts live under `prefix`, `pages` slots packed in order. */
export interface Gen { gen: number; prefix: string; pages: number }

/** What a machine is, in R2: enough to rebuild its disk anywhere. */
export interface Head {
	version: 1;
	machine: string;
	baseId: string;
	gen: number;
	gens: Gen[];
	/** Uint32 triples (page, gen, slot + 1); slot 0 means the page is all zeros. */
	mapKey: string | null;
}

export type MissMode = "prefill" | "pump" | "direct";

export interface DiskStats {
	reads: number; writes: number; flushes: number;
	readBytes: number; writeBytes: number;
	ovlHits: number; ramHits: number; pcacheHits: number; zeroHits: number;
	missReads: number; missPages: number;
	chunks: number; cacheHits: number; r2Gets: number; r2Bytes: number; fetchMs: number;
	pumps: number; prefillMisses: number;
	folds: number; foldPages: number; foldMs: number; foldBytes: number;
}

const newStats = (): DiskStats => ({
	reads: 0, writes: 0, flushes: 0, readBytes: 0, writeBytes: 0,
	ovlHits: 0, ramHits: 0, pcacheHits: 0, zeroHits: 0,
	missReads: 0, missPages: 0, chunks: 0, cacheHits: 0, r2Gets: 0, r2Bytes: 0, fetchMs: 0,
	pumps: 0, prefillMisses: 0, folds: 0, foldPages: 0, foldMs: 0, foldBytes: 0,
});

/** Where a page's bytes live: an R2 object and the page's index in it. null = all zeros. */
interface Loc { obj: string; idx: number; objPages: number }
const locKey = (l: Loc) => `${l.obj}#${l.idx}`;
const pad = (n: number) => String(n).padStart(6, "0");
export const basePrefix = (baseId: string) => `vm/base/${baseId}`;
export const headKey = (machine: string) => `vm/machine/${machine}/head.json`;

function u8(x: unknown): Uint8Array {
	if (x instanceof Uint8Array) return x;
	if (x instanceof ArrayBuffer) return new Uint8Array(x);
	throw new TypeError("expected a blob");
}

export function isZero(b: Uint8Array): boolean {
	const w = b.byteOffset % 8 === 0 && b.length % 8 === 0 ? new BigUint64Array(b.buffer, b.byteOffset, b.length / 8) : b;
	for (let i = 0; i < w.length; i++) if (w[i]) return false;
	return true;
}

/** kwblk hands scatter/gather views into wasm memory; one can start or end mid-block. */
function forEachSlice(offset: number, views: Uint8Array[], visit: (block: number, start: number, slice: Uint8Array) => void) {
	for (const view of views) {
		let pos = 0;
		while (pos < view.length) {
			const start = offset % BLOCK;
			const n = Math.min(BLOCK - start, view.length - pos);
			visit(Math.floor(offset / BLOCK), start, view.subarray(pos, pos + n));
			pos += n;
			offset += n;
		}
	}
}

class Gate {
	#active = 0;
	#queue: (() => void)[] = [];
	constructor(private limit: number) {}
	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.#active >= this.limit) await new Promise<void>(r => this.#queue.push(r));
		this.#active++;
		try { return await fn(); } finally {
			this.#active--;
			this.#queue.shift()?.();
		}
	}
}

export interface PagedDiskOptions {
	storage: Storage;
	bucket: Bucket;
	cache?: ChunkCache | null;
	machine: string;
	base: BaseManifest;
	missMode?: MissMode;
	/** RAM tier, in 64 KiB pages. */
	ramPages?: number;
	/** SQLite page cache bound, in 64 KiB pages. */
	pcachePages?: number;
	/** Concurrent R2/cache fetches (a DO allows 6 connections). */
	fetchConcurrency?: number;
	log?: (msg: string) => void;
}

export class PagedDisk implements BlockDevice {
	readonly blockSize = BLOCK;
	readonly flags = F_FLUSH;
	readonly persistent = true;
	readonly size: number;
	readonly machine: string;
	readonly base: BaseManifest;
	missMode: MissMode;
	/** Part of every edge-cache URL: changing it makes the next reads go to R2 (benchmarks). */
	cacheSalt = "";
	stats = newStats();

	#storage: Storage;
	#sql: Sql;
	#bucket: Bucket;
	#cache: ChunkCache | null;
	#log: (msg: string) => void;
	#present: Set<number>;
	#presentPages: Set<number> | null;
	#gens = new Map<number, Gen>();
	#map = new Map<number, { gen: number; slot: number }>();
	#dirty = new Set<number>();
	#seq = 0;
	#ram = new Map<string, Uint8Array>();
	#ramPages: number;
	#pcachePages: number;
	#pcacheCount = 0;
	#clock = 0;
	#gate: Gate;
	#inflight = new Map<string, Promise<void>>();
	#pending: { locs: Loc[]; resolve: () => void; reject: (e: unknown) => void }[] = [];
	#needed?: { promise: Promise<void>; resolve: () => void };
	#folding: Promise<FoldResult | null> | null = null;
	#flushSeq = 0;

	private constructor(o: PagedDiskOptions) {
		this.#storage = o.storage;
		this.#sql = o.storage.sql;
		this.#bucket = o.bucket;
		this.#cache = o.cache ?? null;
		this.machine = o.machine;
		this.base = o.base;
		this.size = o.base.size;
		this.missMode = o.missMode ?? "pump";
		this.#ramPages = o.ramPages ?? 128;
		this.#pcachePages = o.pcachePages ?? 4096;
		this.#gate = new Gate(o.fetchConcurrency ?? 6);
		this.#log = o.log ?? (() => {});
		this.#present = new Set(o.base.parts);
		this.#presentPages = o.base.pages ? new Set(o.base.pages) : null;
	}

	/**
	 * Open the machine's disk. Local state wins; with none, the machine is rebuilt from its head
	 * in R2 (a reset object, or a fork); with no head either, it starts as the bare base.
	 */
	static async open(o: PagedDiskOptions): Promise<PagedDisk> {
		const d = new PagedDisk(o);
		const sql = d.#sql;
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS ovl (block INTEGER PRIMARY KEY, seq INTEGER NOT NULL, data BLOB NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS pagemap (page INTEGER PRIMARY KEY, gen INTEGER NOT NULL, slot INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS gens (gen INTEGER PRIMARY KEY, prefix TEXT NOT NULL, pages INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS pcache (loc TEXT PRIMARY KEY, data BLOB NOT NULL, used INTEGER NOT NULL)");
		const meta = Object.fromEntries(sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta").toArray().map(r => [r.k, r.v]));
		if (meta.baseId) {
			if (meta.baseId !== o.base.baseId) throw new Error(`machine ${o.machine} is on base ${meta.baseId}, not ${o.base.baseId}`);
			if (meta.machine !== o.machine) throw new Error(`this object holds machine ${meta.machine}, not ${o.machine}`);
		} else {
			const head = await readHead(o.bucket, o.machine);
			if (head && head.baseId !== o.base.baseId) throw new Error(`head of ${o.machine} is on base ${head.baseId}`);
			const map = head?.mapKey ? await getBytes(o.bucket, head.mapKey) : null;
			if (head?.mapKey && !map) throw new Error(`missing ${head.mapKey}`);
			d.#storage.transactionSync(() => {
				sql.exec("INSERT INTO meta VALUES ('baseId', ?), ('machine', ?)", o.base.baseId, o.machine);
				for (const g of head?.gens ?? []) sql.exec("INSERT INTO gens VALUES (?, ?, ?)", g.gen, g.prefix, g.pages);
				if (map) {
					const t = new Uint32Array(map.buffer, map.byteOffset, map.length / 4);
					for (let i = 0; i < t.length; i += 3) sql.exec("INSERT INTO pagemap VALUES (?, ?, ?)", t[i], t[i + 1], t[i + 2] - 1);
				}
			});
			if (head) d.#log(`[disk] ${o.machine}: restored head g${head.gen} (${head.gens.length} gens) from R2`);
		}
		for (const g of sql.exec<Gen>("SELECT gen, prefix, pages FROM gens").toArray()) d.#gens.set(g.gen, g);
		for (const r of sql.exec<{ page: number; gen: number; slot: number }>("SELECT page, gen, slot FROM pagemap").toArray()) d.#map.set(r.page, { gen: r.gen, slot: r.slot });
		for (const r of sql.exec<{ block: number }>("SELECT block FROM ovl").toArray()) d.#dirty.add(r.block);
		d.#seq = sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM ovl").one().s ?? 0;
		d.#pcacheCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pcache").one().n;
		d.#clock = sql.exec<{ u: number | null }>("SELECT MAX(used) AS u FROM pcache").one().u ?? 0;
		return d;
	}

	// ---- locating pages ----

	#loc(page: number, map = this.#map, gens = this.#gens): Loc | null {
		const m = map.get(page);
		if (m) {
			if (m.slot < 0) return null;
			const g = gens.get(m.gen);
			if (!g) throw new Error(`page ${page} maps to unknown gen ${m.gen}`);
			const part = Math.floor(m.slot / PAGES_PER_PART);
			return { obj: `${g.prefix}/part-${pad(part)}`, idx: m.slot % PAGES_PER_PART, objPages: Math.min(PAGES_PER_PART, g.pages - part * PAGES_PER_PART) };
		}
		const part = Math.floor(page / PAGES_PER_PART);
		if (!this.#present.has(part) || (this.#presentPages && !this.#presentPages.has(page))) return null;
		return { obj: `${basePrefix(this.base.baseId)}/part-${pad(part)}`, idx: page % PAGES_PER_PART, objPages: PAGES_PER_PART };
	}

	/** A page's bytes if they are resident (RAM or SQLite), else undefined. */
	#page(page: number): Uint8Array | undefined {
		const loc = this.#loc(page);
		if (!loc) { this.stats.zeroHits++; return ZERO_PAGE; }
		return this.#resident(locKey(loc));
	}

	#resident(key: string): Uint8Array | undefined {
		const hit = this.#ram.get(key);
		if (hit) {
			this.#ram.delete(key);
			this.#ram.set(key, hit);
			this.stats.ramHits++;
			return hit;
		}
		const [row] = this.#sql.exec<{ data: ArrayBuffer }>("SELECT data FROM pcache WHERE loc = ?", key).toArray();
		if (!row) return undefined;
		this.stats.pcacheHits++;
		// No write here (no LRU touch): a guest computing for seconds never yields to the event
		// loop, and writes made meanwhile cannot commit; workerd then resets the object
		// ("storage operation exceeded timeout"). Eviction is therefore oldest-inserted first.
		const data = u8(row.data);
		this.#ramPut(key, data);
		return data;
	}

	#ramPut(key: string, data: Uint8Array) {
		this.#ram.delete(key);
		this.#ram.set(key, data);
		while (this.#ram.size > this.#ramPages) this.#ram.delete(this.#ram.keys().next().value!);
	}

	/** A block's current bytes, or undefined when its page is not resident. */
	#block(block: number): Uint8Array | undefined {
		if (this.#dirty.has(block)) {
			this.stats.ovlHits++;
			const data = u8(this.#sql.exec<{ data: ArrayBuffer }>("SELECT data FROM ovl WHERE block = ?", block).one().data);
			return data.length ? data : ZERO_BLOCK;
		}
		const page = this.#page(Math.floor(block / BLOCKS_PER_PAGE));
		if (!page) return undefined;
		const at = (block % BLOCKS_PER_PAGE) * BLOCK;
		return page.subarray(at, at + BLOCK);
	}

	#missing(block: number, into: Map<string, Loc>) {
		const loc = this.#loc(Math.floor(block / BLOCKS_PER_PAGE))!;
		into.set(locKey(loc), loc);
	}

	// ---- BlockDevice ----

	read(offset: number, views: Uint8Array[]): void | Promise<void> {
		this.stats.reads++;
		for (const v of views) this.stats.readBytes += v.length;
		const missing = this.#tryRead(offset, views);
		if (!missing.length) return;
		this.stats.missReads++;
		return this.#after(missing, () => this.#tryRead(offset, views));
	}

	/** Fill what is resident; return what is not (the caller retries the whole read). */
	#tryRead(offset: number, views: Uint8Array[]): Loc[] {
		const missing = new Map<string, Loc>();
		forEachSlice(offset, views, (block, start, slice) => {
			const data = this.#block(block);
			if (data) slice.set(data.subarray(start, start + slice.length));
			else this.#missing(block, missing);
		});
		return [...missing.values()];
	}

	write(offset: number, views: Uint8Array[]): void | Promise<void> {
		this.stats.writes++;
		let length = 0;
		for (const v of views) length += v.length;
		this.stats.writeBytes += length;
		if (offset < 0 || offset + length > this.size) throw new RangeError("write beyond the disk");
		// Only a partial block needs its old bytes (never, with a 4 KiB logical block size).
		const missing = new Map<string, Loc>();
		forEachSlice(offset, views, (block, _start, slice) => {
			if (slice.length !== BLOCK && !this.#block(block)) this.#missing(block, missing);
		});
		if (!missing.size) return this.#writeNow(offset, views);
		return this.#after([...missing.values()], () => {
			const again = new Map<string, Loc>();
			forEachSlice(offset, views, (block, _s, slice) => { if (slice.length !== BLOCK && !this.#block(block)) this.#missing(block, again); });
			if (!again.size) this.#writeNow(offset, views);
			return [...again.values()];
		});
	}

	#writeNow(offset: number, views: Uint8Array[]) {
		this.#storage.transactionSync(() => {
			forEachSlice(offset, views, (block, start, slice) => {
				let data = slice;
				if (slice.length !== BLOCK) {
					data = new Uint8Array(BLOCK);
					data.set(this.#block(block)!);
					data.set(slice, start);
				}
				const zero = isZero(data);
				// Zeros over a block that already reads as zero (never written, its page a hole) cost
				// nothing. A fresh 100 GiB ext4 zeroes its inode tables in the background; this keeps
				// that free.
				if (zero && !this.#dirty.has(block) && !this.#loc(Math.floor(block / BLOCKS_PER_PAGE))) return;
				this.#sql.exec("INSERT OR REPLACE INTO ovl (block, seq, data) VALUES (?, ?, ?)", block, ++this.#seq, zero ? EMPTY : data);
				this.#dirty.add(block);
			});
		});
	}

	// Each write() is its own SQLite transaction, and the output gate holds every reply until it
	// is durable, so a flush has nothing left to do (as computerplease's DataDisk argues).
	flush() {
		this.stats.flushes++;
		this.#flushSeq++;
	}
	get flushSeq() { return this.#flushSeq; }
	whenFlushed(_after: number) { return Promise.resolve(); }

	// ---- misses ----

	/** Fetch `locs`, then run `retry` until it reports nothing missing. */
	#after(locs: Loc[], retry: () => Loc[]): Promise<void> {
		this.stats.missPages += locs.length;
		const once = (l: Loc[]): Promise<void> => this.#fetchFor(l).then(() => {
			const more = retry();
			if (more.length) return once(more);
		});
		return once(locs);
	}

	#fetchFor(locs: Loc[]): Promise<void> {
		if (this.missMode === "direct") return this.fetch(locs);
		if (this.missMode === "prefill") this.stats.prefillMisses++;
		// pump (and a prefill miss): a live request fetches it, see drive().
		return new Promise((resolve, reject) => {
			this.#pending.push({ locs, resolve, reject });
			this.#needed?.resolve();
			this.#needed = undefined;
		});
	}

	/** Resolves when a read is waiting for the network. */
	needed(): Promise<void> {
		if (this.#pending.length) return Promise.resolve();
		if (!this.#needed) {
			let resolve!: () => void;
			const promise = new Promise<void>(r => (resolve = r));
			this.#needed = { promise, resolve };
		}
		return this.#needed.promise;
	}

	/** Fetch everything waiting, in the calling request. */
	async pump() {
		while (this.#pending.length) {
			this.stats.pumps++;
			const batch = this.#pending.splice(0);
			try {
				await this.fetch(batch.flatMap(p => p.locs));
				for (const p of batch) p.resolve();
			} catch (e) {
				for (const p of batch) p.reject(e);
			}
		}
	}

	/** Run `until` inside this request, fetching for the guest whenever it waits on the disk. */
	async drive<T>(until: Promise<T>): Promise<T> {
		const done = until.then(v => ({ v }));
		for (;;) {
			const r = await Promise.race([done, this.needed().then(() => null)]);
			if (r) return r.v;
			await this.pump();
		}
	}

	/** Bring pages into RAM and the SQLite cache, as coalesced 1 MiB chunk fetches. */
	async fetch(locs: Loc[]): Promise<void> {
		const chunks = new Map<string, { obj: string; chunk: number; objPages: number }>();
		for (const l of locs) {
			const chunk = Math.floor(l.idx / CHUNK_PAGES);
			chunks.set(`${l.obj}@${chunk}`, { obj: l.obj, chunk, objPages: l.objPages });
		}
		await Promise.all([...chunks].map(([key, c]) => {
			let p = this.#inflight.get(key);
			if (!p) {
				p = this.#gate.run(() => this.#fetchChunk(c.obj, c.chunk, c.objPages)).finally(() => this.#inflight.delete(key));
				this.#inflight.set(key, p);
			}
			return p;
		}));
	}

	async #fetchChunk(obj: string, chunk: number, objPages: number) {
		const t0 = Date.now();
		const first = chunk * CHUNK_PAGES;
		const pages = Math.min(CHUNK_PAGES, objPages - first);
		const url = `https://vmdisk.cache/${obj}/${chunk}${this.cacheSalt ? `?s=${this.cacheSalt}` : ""}`;
		let bytes: Uint8Array | null = null;
		const hit = this.#cache ? await this.#cache.match(url).catch(() => undefined) : undefined;
		if (hit) {
			bytes = new Uint8Array(await hit.arrayBuffer());
			this.stats.cacheHits++;
		} else {
			const got = await this.#bucket.get(obj, { range: { offset: first * PAGE, length: pages * PAGE } });
			if (!got) throw new Error(`missing ${obj}`);
			bytes = new Uint8Array(await got.arrayBuffer());
			this.stats.r2Gets++;
			this.stats.r2Bytes += bytes.length;
			// Parts are immutable, so the edge cache never needs invalidating.
			this.#cache?.put(url, new Response(bytes.slice(), { headers: { "cache-control": "public, max-age=31536000, immutable" } })).catch(() => {});
		}
		if (bytes.length !== pages * PAGE) throw new Error(`short read of ${obj} chunk ${chunk}: ${bytes.length}`);
		this.stats.chunks++;
		this.stats.fetchMs += Date.now() - t0;
		this.#storage.transactionSync(() => {
			for (let i = 0; i < pages; i++) {
				// Pages of zeros are never read (they're holes in the base's page list, or slot -1 in a
				// map), so don't spend the cache on them: a 100 GiB base's parts are mostly zeros.
				const page = bytes!.subarray(i * PAGE, (i + 1) * PAGE);
				if (isZero(page)) continue;
				// A copy: a view would pin the whole 1 MiB chunk in the RAM tier.
				this.#cachePut(`${obj}#${first + i}`, page.slice());
			}
		});
		this.#evict();
	}

	#cachePut(key: string, data: Uint8Array) {
		const exists = this.#sql.exec("SELECT 1 FROM pcache WHERE loc = ?", key).toArray().length > 0;
		this.#sql.exec("INSERT OR REPLACE INTO pcache (loc, data, used) VALUES (?, ?, ?)", key, data, ++this.#clock);
		if (!exists) this.#pcacheCount++;
		this.#ramPut(key, data);
	}

	#evict() {
		const over = this.#pcacheCount - this.#pcachePages;
		if (over <= 0) return;
		const n = Math.max(over, Math.ceil(this.#pcachePages / 16)); // evict in batches
		const gone = this.#sql.exec<{ loc: string }>("DELETE FROM pcache WHERE loc IN (SELECT loc FROM pcache ORDER BY used LIMIT ?) RETURNING loc", n).toArray();
		this.#pcacheCount -= gone.length;
		for (const g of gone) this.#ram.delete(g.loc);
	}

	/** Every page the disk can read that is not all zeros. */
	#allLocs(): Loc[] {
		const out = new Map<string, Loc>();
		for (const part of this.#present) {
			for (let i = 0; i < PAGES_PER_PART; i++) {
				const page = part * PAGES_PER_PART + i;
				if (this.#map.has(page)) continue;
				const l = this.#loc(page);
				if (l) out.set(locKey(l), l);
			}
		}
		for (const page of this.#map.keys()) {
			const l = this.#loc(page);
			if (l) out.set(locKey(l), l);
		}
		return [...out.values()];
	}

	/** Make every page resident before boot, so every guest read is synchronous. */
	async prefill(): Promise<{ pages: number; fetched: number }> {
		const all = this.#allLocs();
		if (all.length > this.#pcachePages) throw new Error(`disk has ${all.length} pages, more than the ${this.#pcachePages}-page cache: use pump mode`);
		const have = new Set(this.#sql.exec<{ loc: string }>("SELECT loc FROM pcache").toArray().map(r => r.loc));
		const want = all.filter(l => !have.has(locKey(l)));
		await this.fetch(want);
		return { pages: all.length, fetched: want.length };
	}

	// ---- fold ----

	/** Upload the overlay as a new generation, repoint the map, publish the head. One at a time. */
	fold(): Promise<FoldResult | null> {
		this.#folding ??= this.#fold().finally(() => { this.#folding = null; });
		return this.#folding;
	}

	async #fold(): Promise<FoldResult | null> {
		const t0 = Date.now();
		const blocks = this.#sql.exec<{ block: number }>("SELECT block FROM ovl ORDER BY block").toArray().map(r => r.block);
		if (!blocks.length) return null;
		const byPage = new Map<number, number[]>();
		for (const b of blocks) {
			const p = Math.floor(b / BLOCKS_PER_PAGE);
			let list = byPage.get(p);
			if (!list) byPage.set(p, (list = []));
			list.push(b);
		}
		// Pages the overlay only partly covers need their current bytes.
		const need = new Map<string, Loc>();
		for (const [p, list] of byPage) {
			if (list.length === BLOCKS_PER_PAGE) continue;
			const l = this.#loc(p);
			if (l) need.set(locKey(l), l);
		}
		await this.fetch([...need.values()]);

		const gen = Math.max(0, ...this.#gens.keys()) + 1;
		const prefix = `vm/layer/${this.machine}/g${gen}`;
		const pages = [...byPage.keys()].sort((a, b) => a - b);
		const placed: { page: number; slot: number }[] = [];
		const folded: { block: number; seq: number }[] = [];
		let part = new Uint8Array(PART_BYTES);
		let inPart = 0;
		let slots = 0;
		let bytes = 0;
		const uploads: Promise<unknown>[] = [];
		const flushPart = async () => {
			if (!inPart) return;
			const n = Math.floor((slots - 1) / PAGES_PER_PART);
			const body = part.subarray(0, inPart * PAGE);
			const key = `${prefix}/part-${pad(n)}`;
			bytes += body.length;
			uploads.push(this.#gate.run(() => this.#bucket.put(key, body)));
			// Seed the cache with the new locations so the next read of these pages is local.
			this.#storage.transactionSync(() => {
				for (let i = 0; i < inPart; i++) this.#cachePut(`${key}#${i}`, body.slice(i * PAGE, (i + 1) * PAGE));
			});
			part = new Uint8Array(PART_BYTES);
			inPart = 0;
			if (uploads.length >= 6) await Promise.all(uploads.splice(0));
		};
		for (const p of pages) {
			const page = new Uint8Array(PAGE);
			const list = byPage.get(p)!;
			if (list.length !== BLOCKS_PER_PAGE) {
				let cur = this.#page(p);
				if (!cur) { // evicted since the fetch above
					await this.fetch([this.#loc(p)!]);
					cur = this.#page(p)!;
				}
				page.set(cur);
			}
			for (const b of list) {
				const [row] = this.#sql.exec<{ seq: number; data: ArrayBuffer }>("SELECT seq, data FROM ovl WHERE block = ?", b).toArray();
				if (!row) continue;
				const data = u8(row.data);
				page.set(data.length ? data : ZERO_BLOCK, (b % BLOCKS_PER_PAGE) * BLOCK);
				folded.push({ block: b, seq: row.seq });
			}
			if (isZero(page)) { placed.push({ page: p, slot: -1 }); continue; }
			part.set(page, inPart * PAGE);
			placed.push({ page: p, slot: slots++ });
			if (++inPart === PAGES_PER_PART) await flushPart();
		}
		await flushPart();
		await Promise.all(uploads);

		// One transaction: the new generation becomes visible and the folded overlay rows go.
		// A row rewritten since we read it keeps its newer seq and stays in the overlay.
		this.#storage.transactionSync(() => {
			this.#sql.exec("INSERT INTO gens VALUES (?, ?, ?)", gen, prefix, slots);
			for (const { page, slot } of placed) this.#sql.exec("INSERT OR REPLACE INTO pagemap VALUES (?, ?, ?)", page, gen, slot);
			for (const { block, seq } of folded) {
				if (this.#sql.exec("DELETE FROM ovl WHERE block = ? AND seq = ? RETURNING block", block, seq).toArray().length) this.#dirty.delete(block);
			}
		});
		this.#gens.set(gen, { gen, prefix, pages: slots });
		for (const { page, slot } of placed) this.#map.set(page, { gen, slot });
		const head = await this.publishHead();
		const ms = Date.now() - t0;
		this.stats.folds++;
		this.stats.foldPages += pages.length;
		this.stats.foldMs += ms;
		this.stats.foldBytes += bytes;
		this.#log(`[disk] ${this.machine}: fold g${gen}: ${blocks.length} blocks -> ${pages.length} pages (${slots} uploaded, ${(bytes / 1048576).toFixed(1)} MiB) in ${ms} ms`);
		return { gen, blocks: blocks.length, pages: pages.length, uploaded: slots, bytes, ms, head };
	}

	/**
	 * Fork while running: a new machine whose disk is this one as of now. The overlay, map and
	 * generations are read in one synchronous step, so the copy is a single point in time (the
	 * guest writes on this same thread): what a power cut at that instant would leave, which
	 * ext4's journal handles. The snapshot's dirty pages become the fork's own generation under
	 * vm/layer/<to>/; every other page is shared. This machine is not stopped, folded or changed.
	 */
	forkTo(to: string): Promise<Head> {
		// ---- the point in time: taken synchronously, at the call ----
		const rows = this.#sql.exec<{ block: number; data: ArrayBuffer }>("SELECT block, data FROM ovl ORDER BY block").toArray()
			.map(r => ({ block: r.block, data: u8(r.data).slice() }));
		const map = new Map(this.#map), gens = new Map(this.#gens);
		return this.#forkFrom(to, rows, map, gens);
	}

	async #forkFrom(to: string, rows: { block: number; data: Uint8Array }[], map: Map<number, { gen: number; slot: number }>, gens: Map<number, Gen>): Promise<Head> {
		if (await readHead(this.#bucket, to)) throw new Error(`${to} already exists`);
		// ---- the rest only reads immutable objects ----
		const byPage = new Map<number, { block: number; data: Uint8Array }[]>();
		for (const r of rows) {
			const p = Math.floor(r.block / BLOCKS_PER_PAGE);
			let list = byPage.get(p);
			if (!list) byPage.set(p, (list = []));
			list.push(r);
		}
		const need = new Map<string, Loc>();
		for (const [p, list] of byPage) {
			const l = list.length < BLOCKS_PER_PAGE ? this.#loc(p, map, gens) : null;
			if (l) need.set(locKey(l), l);
		}
		await this.fetch([...need.values()]);
		const gen = Math.max(0, ...gens.keys()) + 1;
		const prefix = `vm/layer/${to}/g${gen}`;
		let part = new Uint8Array(PART_BYTES), inPart = 0, slots = 0;
		const uploads: Promise<unknown>[] = [];
		const flush = () => {
			if (!inPart) return;
			uploads.push(this.#gate.run(() => this.#bucket.put(`${prefix}/part-${pad(Math.floor((slots - 1) / PAGES_PER_PART))}`, part.subarray(0, inPart * PAGE))));
			part = new Uint8Array(PART_BYTES);
			inPart = 0;
		};
		for (const p of [...byPage.keys()].sort((a, b) => a - b)) {
			const page = new Uint8Array(PAGE), list = byPage.get(p)!;
			if (list.length < BLOCKS_PER_PAGE) {
				const l = this.#loc(p, map, gens);
				if (l) {
					let cur = this.#resident(locKey(l));
					if (!cur) { await this.fetch([l]); cur = this.#resident(locKey(l))!; }
					page.set(cur);
				}
			}
			for (const r of list) page.set(r.data.length ? r.data : ZERO_BLOCK, (r.block % BLOCKS_PER_PAGE) * BLOCK);
			if (isZero(page)) { map.set(p, { gen, slot: -1 }); continue; }
			part.set(page, inPart * PAGE);
			map.set(p, { gen, slot: slots++ });
			if (++inPart === PAGES_PER_PART) flush();
		}
		flush();
		await Promise.all(uploads);
		gens.set(gen, { gen, prefix, pages: slots });
		const head = await writeHead(this.#bucket, to, this.base.baseId, gen, gens, map);
		this.#log(`[disk] ${this.machine}: forked to ${to}: ${rows.length} unsaved blocks -> ${slots} pages, ${map.size} mapped`);
		return head;
	}

	/** Write the map and head to R2: from here the machine no longer needs this object. */
	async publishHead(): Promise<Head> {
		return writeHead(this.#bucket, this.machine, this.base.baseId, Math.max(0, ...this.#gens.keys()), this.#gens, this.#map);
	}

	/** The guest stopped: drop reads it was waiting on (they hold views into its memory). */
	detach() {
		const gone = this.#pending.splice(0);
		for (const p of gone) p.reject(new Error("guest stopped"));
		this.#needed = undefined;
		return gone.length;
	}

	// ---- admin ----

	/** Forget every cached page (RAM and SQLite); the overlay and map stay. */
	evictCache() {
		this.#sql.exec("DELETE FROM pcache");
		this.#pcacheCount = 0;
		this.#ram.clear();
	}

	info() {
		return {
			machine: this.machine,
			baseId: this.base.baseId,
			missMode: this.missMode,
			sizeBytes: this.size,
			ovlBlocks: this.#dirty.size,
			ovlBytes: this.#dirty.size * BLOCK,
			mappedPages: this.#map.size,
			gens: this.#gens.size,
			pcachePages: this.#pcacheCount,
			pcacheLimit: this.#pcachePages,
			ramPages: this.#ram.size,
			pendingMisses: this.#pending.length,
			stats: { ...this.stats },
		};
	}

	get ovlBytes() { return this.#dirty.size * BLOCK; }
	get folding() { return this.#folding !== null; }
	get mappedPages() { return this.#map.size; }
	get gen() { return Math.max(0, ...this.#gens.keys()); }
}

export interface FoldResult { gen: number; blocks: number; pages: number; uploaded: number; bytes: number; ms: number; head: Head }

async function getBytes(bucket: Bucket, key: string): Promise<Uint8Array | null> {
	const got = await bucket.get(key);
	return got ? new Uint8Array(await got.arrayBuffer()) : null;
}

async function writeHead(bucket: Bucket, machine: string, baseId: string, gen: number, gens: Map<number, Gen>, map: Map<number, { gen: number; slot: number }>): Promise<Head> {
	const t = new Uint32Array(map.size * 3);
	let i = 0;
	for (const [page, m] of map) { t[i++] = page; t[i++] = m.gen; t[i++] = m.slot + 1; }
	const mapKey = map.size ? `vm/machine/${machine}/map-g${gen}.bin` : null;
	if (mapKey) await bucket.put(mapKey, new Uint8Array(t.buffer));
	const head: Head = { version: 1, machine, baseId, gen, gens: [...gens.values()].sort((a, b) => a.gen - b.gen), mapKey };
	await bucket.put(headKey(machine), JSON.stringify(head));
	return head;
}

export async function readHead(bucket: Bucket, machine: string): Promise<Head | null> {
	const bytes = await getBytes(bucket, headKey(machine));
	return bytes ? JSON.parse(new TextDecoder().decode(bytes)) as Head : null;
}

/** Fork: the new machine's head points at the same generations, so nothing is copied but the map. */
export async function forkHead(bucket: Bucket, from: string, to: string): Promise<Head> {
	const src = await readHead(bucket, from);
	if (!src) throw new Error(`${from} has no head in R2 (fold it first)`);
	if (await readHead(bucket, to)) throw new Error(`${to} already exists`);
	let mapKey: string | null = null;
	if (src.mapKey) {
		const map = await getBytes(bucket, src.mapKey);
		if (!map) throw new Error(`missing ${src.mapKey}`);
		mapKey = `vm/machine/${to}/map-g${src.gen}.bin`;
		await bucket.put(mapKey, map);
	}
	const head: Head = { ...src, machine: to, mapKey };
	await bucket.put(headKey(to), JSON.stringify(head));
	return head;
}

/** Build a base from (block index, 4 KiB block) pairs: only parts with data are uploaded. */
export async function uploadBase(bucket: Bucket, baseId: string, size: number, blocks: Iterable<[number, Uint8Array]>): Promise<BaseManifest> {
	const blocksPerPart = PART_BYTES / BLOCK;
	const parts = new Map<number, Uint8Array>();
	for (const [index, data] of blocks) {
		if (isZero(data)) continue;
		const n = Math.floor(index / blocksPerPart);
		let part = parts.get(n);
		if (!part) parts.set(n, (part = new Uint8Array(PART_BYTES)));
		part.set(data, (index % blocksPerPart) * BLOCK);
	}
	const prefix = basePrefix(baseId);
	const order = [...parts.keys()].sort((a, b) => a - b);
	const gate = new Gate(6);
	await Promise.all(order.map(n => gate.run(() => bucket.put(`${prefix}/part-${pad(n)}`, parts.get(n)!))));
	const pages: number[] = [];
	for (const n of order) {
		const part = parts.get(n)!;
		for (let i = 0; i < PAGES_PER_PART; i++) if (!isZero(part.subarray(i * PAGE, (i + 1) * PAGE))) pages.push(n * PAGES_PER_PART + i);
	}
	const manifest: BaseManifest = { baseId, size, pageSize: PAGE, pagesPerPart: PAGES_PER_PART, parts: order, pages };
	await bucket.put(`${prefix}/manifest.json`, JSON.stringify(manifest));
	return manifest;
}

export async function readBase(bucket: Bucket, baseId: string): Promise<BaseManifest | null> {
	const bytes = await getBytes(bucket, `${basePrefix(baseId)}/manifest.json`);
	return bytes ? JSON.parse(new TextDecoder().decode(bytes)) as BaseManifest : null;
}
