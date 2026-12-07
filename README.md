# a computer made of pages

**Try it: https://pagedb-vm-disk.do-pool-lab.workers.dev** · **a swarm: https://pagedb-vm-disk.do-pool-lab.workers.dev/swarm**

A real Linux computer inside one Cloudflare Durable Object, whose 100 GB disk is 64 KiB pages in R2.
Fork it while it runs, wipe the object and it boots back byte for byte, half a cent an hour.
Measurements and costs: [docs/results.md](docs/results.md).

A machine per name. Each runs [unkernel](https://github.com/pithings/unkernel) (Linux compiled to
wasm; aarch64 Alpine user space under its kwemu emulator) inside one Durable Object, the way
[computerplease.dev](https://github.com/southpolesteve/computerplease) does. The difference is the
data disk: computerplease keeps it in the object's SQLite (128 MiB). Here it is a 100 GB ext4 (a sparse image in R2: 165 non-zero pages, the rest holes) whose
durable home is R2, served through the tiers of [pagedb](https://github.com/nyacg/pagedb), where this
started as a spike (`spikes/vm-disk`, history kept):

```
guest read ──> overlay (dirty 4 KiB blocks, SQLite) ──> RAM LRU (64 KiB pages) ──> SQLite page cache
           ──> edge Cache API ──> R2 (1 MiB ranged GETs, 6 at a time)

guest write ─> overlay, one SQLite transaction per write (the output gate makes it durable)
fold ────────> pages the overlay touched -> a new generation of 4 MiB parts in R2;
               page map + head published to R2; overlay rows dropped
```

| R2 key | what |
|---|---|
| `vm/base/<id>/part-NNNNNN`, `manifest.json` | the base: unkernel's own `kwdata` ext4 template (the wasm section `unkernel.datadisk`), only parts with data |
| `vm/layer/<machine>/g<gen>/part-NNNNNN` | fold generations: changed 64 KiB pages, packed, append-only |
| `vm/machine/<machine>/head.json`, `map-g<gen>.bin` | the machine: base id, generations, page → (gen, slot) map |

So the object is a cache. `reset` wipes it and the machine comes back from its head.

**Fork** (the terminal's fork button, `POST /m/ID/fork`) copies a running machine's *disk*, not its
memory. The original isn't stopped. The guest runs `sync`, then the overlay, page map and
generations are read in one synchronous step, so the copy is one point in time: what a power cut
at that instant would leave, which ext4's journal recovers from. The copy's unsaved pages become
its own generation under `vm/layer/<fork>/`. Every other page is shared, and only the map is new.
The fork boots its own kernel in its own object, so both machines run at once and diverge from
there. In production a fork took 53 ms in the object (1.3 s for the request) and booted in about
5 s in a new tab.

## Running

```sh
npm install                                  # unkernel, wrangler, tsx
gh release download v0.2.0-261127-3b71fa5 -R pithings/unkernel -p alpine.erofs -D assets
node --import tsx --test paged-disk.test.ts hooks.test.ts  # the disk against a reference array; hooks
echo ADMIN_TOKEN=local > .dev.vars && npx wrangler dev --local
# deploy: set CLOUDFLARE_API_TOKEN, create an R2 bucket and name it in wrangler.jsonc
# (r2_buckets; the live one is called "pagedb"), then:
npx wrangler deploy
npx wrangler secret put ADMIN_TOKEN
node bench.mjs https://pagedb-vm-disk.do-pool-lab.workers.dev $TOKEN vm1 64
```

Public, no auth (the URL is the key): `https://pagedb-vm-disk.do-pool-lab.workers.dev/` is the landing
page, and `/new` mints a random 20-character id and redirects to the machine's terminal at `/m/<id>`.
That URL is the only key: about 103 bits of security through obscurity. The terminal page can save
the machine to R2 and fork it.

- **Network** (`net.ts`): unkernel's `NetStack` (TCP/IP in the host) over Workers' outbound sockets,
  with DNS over HTTPS. Only TCP to ports 80 and 443, at most 16 connections, no private or reserved addresses.
- **Agent** (`agent.ts`): `agent "…"` in the guest is an unkernel host command. The model,
  `@cf/deepseek-ai/deepseek-v4.1-flash-1017` on Workers AI, runs in the Durable Object, and its
  tools (`sh`, `read_file`, `write_file`) run back in the VM as the calling user. Each run is its
  own request to the object (`runHostJob`), started by whichever request is driving the guest.
  Limited to 30 prompts an hour and 150 a day per machine. `agent -c` follows up and `agent --reset` forgets.

Admin (`ADMIN_TOKEN`): `/console?m=NAME&token=TOKEN` (a terminal for any name), `POST /exec?m=NAME`
(body: a shell command, run as root), and `/admin/{info,fold,evict,stop,checkpoint,reset,mode,fork}`.
`bench.mjs` uses these; see `worker.ts`.

## Cron, for a machine that sleeps

The guest only runs while a request drives it, so `crond` inside it would stop with the machine.
Instead the host reads `/etc/crontabs/root` (`crontab -e`) on boot, after commands and terminal
activity, and at stop, and sets a Durable Object alarm for the next due minute (`cron.ts`, UTC).
The alarm boots the machine, sets its clock, runs the due jobs as root in `/root` (output appended
to `/var/log/cron.log`), re-reads the crontab, and stops the machine if nobody was using it.

- At most one run per machine every 5 minutes (`CRON_MIN_INTERVAL_S`).
- After 20 runs with no one using the machine (`CRON_MAX_UNATTENDED`), cron pauses; the next visit resumes it.
- Alpine's stock `run-parts /etc/periodic/*` lines are skipped while those folders are empty.
- The clock: the guest's time comes from the host at boot but starts ~2 s behind (Workers' clock
  doesn't advance while the boot computes) and drifts. The host sets it with `date -s` at boot, at
  each crontab read, and before each job. Measured: jobs saw 06:04:00 and 06:09:00 exactly.

## Hooks: endpoints on a computer that sleeps (`/root/hooks`)

Each machine has a public URL, `/p/<pid>/`.
- The pid is a hash of the machine's id and the admin token, mapped to the machine in R2 (`vm/preview/<pid>`).
- It doesn't reveal the machine's key: someone who has it can call the endpoints but can't open the terminal.
- **web ↗** in the terminal, or `hooks` in the guest, prints it.

`/root/hooks` routes requests to that URL (`hooks.ts`), one rule a line, first match wins:

```
# METHOD  PATH      ACTION
GET       /hello    run echo "hello, it is $(date -u)"
POST      /deploy   run cd /root/site && git pull && python3 build.py
*         /api/*    port 3000 node /root/api.js
*         /*        port 8080 python3 -m http.server 8080
```

**`run CMD`** runs CMD for each request, like CGI:
- It runs as root in `/root`, with up to 60 s.
- The request body is on stdin.
- `REQUEST_METHOD`, `PATH_INFO`, `QUERY_STRING`, `CONTENT_TYPE` and the request's headers as `HTTP_*` are in the environment.
- Stdout is the response, optionally after a CGI header block (`Status:`, `Content-Type:`, `Location:`).

**`port N [CMD]`** forwards the request to `127.0.0.1:N`. If nothing listens there, it starts CMD in the background (logging to `/tmp/hook-N.log`) and waits up to 40 s.

**Without `/root/hooks`**, everything goes to port 8080, started by `/root/serve.sh` if it exists (the earlier behaviour).

A request boots the machine if it was asleep. So a hook is an endpoint, or a webhook (GitHub's `X-GitHub-Event` and signature headers come through), that costs nothing between calls.

- **In the guest:**
  - `hooks` shows the URL and the parsed rules, with errors by line number.
  - `hooks init` writes an example.
  - `hooks call [METHOD] /path [BODY]` sends a request through the same router. The public URL is a Cloudflare address, and Workers can't open sockets to those, so curl to it fails from inside.
- **The agent:** its system prompt has the machine's URL and the format. Asked for "GET /roll returns a random dice roll as JSON", it wrote a script and the hook line, and the public URL answered with `application/json`.
- **Measured:**

  | | |
  |---|---|
  | Run hook, machine awake | 0.1–0.3 s |
  | Machine asleep (boot, then run) | 2.5–6 s |
  | Port hook that boots the machine and starts `python3 -m http.server` | 9.8 s, then 0.12 s |

- **Retries:** stopping a machine and booting it straight away often reset the object for going over its memory limit (README "What broke": the old guest's memory isn't freed in time). `/p/` now retries those resets, as the admin routes do: 6 of 6 cold calls answered. A reset after a hook has run would run it twice; in practice they happen while the guest is being allocated.
- **Anyone with the URL can call every hook.**

## A Durable Object inside a Durable Object (`/new?tpl=workerd`)

The `workerd` template is Alpine with Cloudflare's own runtime, [workerd](https://github.com/cloudflare/workerd),
installed. Port 8080 serves a counter Durable Object whose SQLite lives on the machine's disk
(`guest/workerd/`). Press **web ↗** and each request runs through all of these:

1. the Worker;
2. the machine's Durable Object;
3. Linux in wasm;
4. workerd (aarch64, interpreted);
5. the inner Durable Object.

`?name=` picks another instance of the inner object.

- **glibc on Alpine:**
  - workerd's linux-arm64 build needs glibc 2.27 or later (`libc`, `libm`, `libdl`, `libpthread`, `librt`).
  - `/root/do/run` starts it through Debian 13's `ld-linux-aarch64.so.1 --library-path /opt/glibc`, with no gcompat.
  - The guest has no IPv6, so the socket listens on `0.0.0.0:8080`, not `*:8080`.
- **Memory:**
  - workerd's binary is 159 MB, more than the 64 MiB guest, but the MMU pages it in from disk as it's used.
  - workerd peaks at 32–35 MB RSS, leaving about 31 MiB available.
- **Start:**
  - Locally under Node, interpreter only: about 0.1 s.
  - In production, about 17 s on a fresh machine, paging in about 71 MB of the binary, 40 MB of it from R2.
  - The first request through a fork's preview URL takes 18–21 s, because it boots the machine, then workerd. After that, requests take 0.14–0.4 s.
- **Restart:** `/root/serve.sh` runs workerd, so the preview proxy starts it again once the machine has slept. The count survived a stop and a cold boot (5 s).
- **Fork:** forking the machine forks the inner Durable Object.
  - Measured: a fork taken at visit #4 continued at #5 and #6.
  - Meanwhile the original went on to #7.
  - Each went on from the shared state independently.
- **Making the template:**
  - `guest/workerd/setup.sh tpl-workerd` (needs `VMTOKEN`) writes the files through `/exec` and runs `install.sh`, which downloads workerd from GitHub releases. Then empty `/root/do/data` and call `/admin/checkpoint?m=tpl-workerd`.
  - The glibc files go up from the host, in 48 KB pieces because a command is at most 64 KB. `unxz` of Debian's `data.tar.xz` inside the Durable Object pushed it over 128 MB and reset it. The same command was fine in a 64 MiB guest under Node.
  - `install.sh` works on its own on any aarch64 Alpine, fetching the `.deb` itself.

## Tidy, for a machine nobody uses

A machine's page cache (up to `PCACHE_PAGES` x 64 KiB in its SQLite) is a copy of pages that are
also in R2. An hour after a machine was last used (`TIDY_AFTER_MIN`), the same alarm that serves
cron folds any unsaved writes into R2 and drops the cache. The next boot refills it: 1 s from the
edge cache, about 10 s from R2. Cron, agent history and the id stay. `/admin/tidy?id=<object id>`
does it now, for any machine. The first sweep took 585 machines from 30.4 GB of SQLite to 0.07 GB.

## Limits (a public link costs money)

`limits.ts` keeps fixed-window counters in a `Limits` Durable Object: one object per IP and one global. All limits are vars in `wrangler.jsonc`; `/admin/limits` shows the global counts.

| limit | default | what happens when it is hit |
|---|---|---|
| new machines per IP | 5 an hour, 20 a day (`/new` and forks) | a 429 page that says when to try again |
| new machines in all | 1,000 a day | a 429 page |
| AI model calls, whole experiment | 3,000 a day, 20,000 in all (one `agent` prompt makes up to 16) | `agent` says the budget is spent; the machine keeps working |
| AI prompts per machine | 30 an hour, 150 a day (`agent.ts`) | `agent` says so |

A public id must be minted by `/new` or a fork, so a made-up 20-character id gets a 404. A machine whose object was wiped is still recognised by its head in R2.

## Miss modes (`/admin/mode?v=`)

A guest read whose page is not in the object is the open question: computerplease found that a
block read returning a Promise could leave the guest stalled in workerd, so it keeps every read
synchronous. The spike has three answers:

- `prefill`: fetch every non-zero page into SQLite before boot; every read is synchronous. Bounded by the object's storage (`PCACHE_PAGES`).
- `pump`: the read returns a Promise and queues its pages; whichever live request is driving the guest (an `/exec`, the terminal's read loop) fetches them (`PagedDisk.drive`).
- `direct`: the read fetches by itself.

Results: [docs/results.md](docs/results.md). In short:
- In production, both `pump` and `direct` lazy reads completed every cold read without a stall. A cold read of 16 MiB takes 2.1–2.3 s from R2, about 0.5 s from the edge cache, and 0.2 s from SQLite.
- A wiped object rebuilt itself from R2 with matching hashes.
- Forks share all data.

Open problem: occasionally the guest spins without yielding and the object stops answering until the CPU limit (5 minutes) resets it.

## Files

- `paged-disk.ts`: the block device (overlay, page map, tiers, fold, head, fork). No unkernel imports, so it is tested in node.
- `paged-disk.test.ts`: random I/O against a reference array, with folds, evictions, reopen, restore from R2, fork, a fold racing a write.
- `vm.ts`: the `Vm` object (boot, exec, pty sessions, folds run after the request that filled the overlay), after computerplease's `src/tenant.ts`. No alarms while a guest runs: an alarm invocation can become the request that last woke the kernel.
- `base.ts`: the base from the kernel's data-disk template.
- `hooks.ts`: parsing and matching `/root/hooks`, CGI environment and responses. No unkernel imports; `hooks.test.ts` tests it in node.
- `guest/workerd/`: the workerd template's guest files (`config.capnp`, `counter.js`, `run`, `serve.sh`, `install.sh`) and `setup.sh`, which builds a template machine.
- `worker.ts`: routes and the terminal's WebSocket bridge. `assets/terminal.html`: the terminal.
- `assets/landing.html`: the landing page, with no build step. It opens as a grey corporate page ("PageCorp®") with one odd thing on it, a 64 KiB page. Taking the page melts the cover into a WebGL world with a synthesized soundtrack. Text typed into the walking computer runs on a new machine (`/new?run=`). Escape returns to the grey page, and `?awake` skips it. After psychoscript.com.
- `assets/compare.json`: the comparison with computerplease, E2B, Daytona and others (list prices, 2026-12-01).
- `net.ts`: the guest's network. `agent.ts`: the `agent` command.
- `wait-async.ts`: computerplease's workerd fix for `Atomics.waitAsync` (MIT).
- `bench.mjs`: the scenarios in the results doc.

MIT (see LICENSE). unkernel, a dependency, is GPL-2.0 (kernel) / MIT (JS). `wait-async.ts` and the VM lifecycle in `vm.ts` follow computerplease (MIT, Steve Faulkner).
