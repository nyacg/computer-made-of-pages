# VM1: a Linux VM's disk on pagedb tiers, inside a Durable Object (2026-11-30 / 12-01)

Code: this repository (worker `pagedb-vm-disk`; it began as `spikes/vm-disk` in pagedb). unkernel `0.2.0-261127-3b71fa5`, the version
computerplease.dev runs: aarch64 Alpine 3.24 under kwemu, `jit: false`. The data disk is
`PagedDisk`, a 4 GiB ext4 (unkernel's `kwdata` template) whose base, fold generations and head
live in R2. The object's SQLite holds only the overlay and a page cache. Timings are wall clock at
the client (a laptop in California), including about 0.1–0.2 s per request. The guest's own clocks are useless,
because Workers only advance time across I/O: `dd` reports 16.0EB/s.

## Production results (16 MiB file, machine `vm7`)

| step | wall | notes |
|---|---|---|
| first boot of a new machine + `uname` | 3.8 s | base from R2 (45 non-zero pages, prefill) |
| write 16 MiB (`dd if=/dev/urandom`, `sync`) | 1.0 s | 2 requests; 4,100 overlay rows in SQLite |
| `sha256sum` 16 MiB, guest page cache warm | 6.0 s | the emulated CPU: about 2.7 MB/s |
| checkpoint (fold), then **wipe the object** | — | |
| boot from the R2 head + `sha256sum` | 9.5 s | **hash matches**: the machine came back from R2 alone |
| read 16 MiB, object cache warm (guest cache dropped) | 0.20 s | SQLite page cache |
| cold boot, `pump` mode, object and edge cache dropped | 3.1 s | lazy: no prefill |
| cold read 16 MiB from **R2**, `pump` | 2.3 s | 1 MiB ranged GETs, 6 at a time |
| same read, from the edge cache (`pump`, twice) | 0.65 / 0.54 s | |
| cold boot, `direct` mode | 3.8 s | |
| cold read 16 MiB from **R2**, `direct` | 2.1 s | |
| same read, from the edge cache (`direct`, twice) | 0.58 / 0.50 s | |
| verify after the `pump` and `direct` reads | 5.7 s each | hash matches |
| fork `vm7` -> `vm7-fork`, boot the fork, read | 3.9 + 3.9 s | inherited hash matches; no page copied, only the map |
| fork diverges; original re-read | | the fork's hash changed, `vm7` unchanged |

Larger runs (64 MiB, machines `vm2` to `vm4`):

| step | result |
|---|---|
| fold of a 66 MiB overlay (16,760 blocks) | 1,056 pages and 66 MiB uploaded in 7.8–8.3 s |
| boot from the R2 head after a wipe | prefilled 1,095 pages (68 MiB) from R2 in 4.6 s |
| boot plus `sha256sum` of 64 MiB | 23.9 s, hash matches |
| warm read of 64 MiB from the object's SQLite cache | 0.55 s (about 120 MB/s) |
| `sha256sum` of 64 MiB | 18–29 s (the interpreter) |

Lazy (`pump`) cold boots in a stop / evict-everything / boot loop: **8/8, then 8/9, then 8/8**.
That was after the memory fixes below. Each took 0.9–6.0 s.

## What the spike shows

1. **The disk can live in R2 and the object can be a cache.** After a fold, `reset` deletes
   every byte of the object's storage. The machine reboots from `vm/machine/<name>/head.json`
   with identical file contents. A fork copies the head and the map (8 bytes per folded page),
   not data. A 4 GiB disk costs 45 pages of base. Folds upload only the pages that changed.
2. **Lazy reads from R2 worked in production.** computerplease reports that block reads returning
   a Promise stalled its guest in workerd, so it prefills everything. Here, both `pump` (the
   live request fetches) and `direct` (the read fetches by itself) completed:
   - every cold read and every verify above;
   - about 30 lazy cold boots;
   - no read stalled.

   The difference may be how the request that drives the guest stays alive: `/exec` and the terminal's
   read loop always await `PagedDisk.drive()`. This doesn't prove it never stalls; it didn't in this sample.
3. **Throughput is set by where the page is.** Reading 16 MiB takes 2.1–2.3 s from R2,
   about 0.5 s from the edge cache, and 0.2 s from SQLite. Guest CPU dominates everything else:
   the interpreter hashes at 2–3 MB/s.

## What broke, and what the spike does about it

| problem | cause | handling |
|---|---|---|
| "Durable Object exceeded its CPU time limit" | guest CPU (`sha256sum` of 64 MiB) all lands in one request; the default limit is 30 s | `limits.cpu_ms` 300 s (the maximum); the bench writes in 8 MiB requests |
| "isolate exceeded its memory limit" on about every 2nd or 3rd reboot within one isolate | a stopped kernel's 64 MiB is not reclaimed before the next `createKernel`; also the RAM tier kept views that pinned whole 1 MiB chunks (fixed) | page copies, `detach()` on stop. When the kernel log shows the reset, the object aborts and the Worker retries, up to 3 times |
| after a memory reset, every guest block I/O fails and ext4 falls back to tmpfs | the instance's storage handle stays broken, as computerplease also found | `SELECT 1` check before boot, abort on a poisoned boot |
| "storage operation exceeded timeout" | a write on the read path (an LRU touch per page-cache hit) during a guest compute stretch that never yields | no writes on the read path; eviction is FIFO |
| object wedged, not even `/admin/info` answers, until the CPU limit resets it | the guest spins without yielding. Hypothesis: time does not advance inside a synchronous stretch, so a kernel wait-on-time loop never exits. **Unresolved.** | seen 3–4 times in about 200 guest requests. The CPU limit (5 minutes) resets the object; CPU-limit resets are not retried |

The laptop's network also dropped several long requests (ECONNRESET, and a sleep). `bench.mjs` now retries those, because every step is idempotent.

## Local (`wrangler dev`, 16 MiB)

Every scenario passed, including `pump` and `direct` cold reads with matching hashes and the fork.
Boots took 0.13–0.3 s. Local workerd did not reproduce the memory or CPU limits.

## Not done

- Compacting superseded slots in old generations.
- A head-of-line guard so that two objects for the same machine can't both write a head.
- Snapshots: the disk's `snapshotState` and `snapshotSeal` would make memory snapshots possible.
- The guest livelock.
