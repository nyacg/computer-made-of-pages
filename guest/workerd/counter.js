// The inner Durable Object: a visit counter in its own SQLite, on the machine's disk.
// GET /            a page (or plain text for curl): you are two Durable Objects deep
// GET /spin?n=N    N rounds of a small integer loop, in the inner object (for timing from outside)
import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS visits (n INTEGER PRIMARY KEY, at TEXT NOT NULL)");
  }

  visit() {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT INTO visits (at) VALUES (?)", new Date().toISOString());
    const { n } = sql.exec("SELECT count(*) AS n FROM visits").one();
    const { first } = sql.exec("SELECT min(at) AS first FROM visits").one();
    return { n, first };
  }

  spin(n) {
    let x = 0;
    for (let i = 0; i < n; i++) x = (x * 31 + i) % 1000003;
    return x;
  }
}

const LEVELS = [
  ["Cloudflare's network", "reality"],
  ["a Durable Object", "a computer made of pages, its disk in R2"],
  ["Linux 7.3", "compiled to WebAssembly (unkernel)"],
  ["workerd", "Cloudflare's runtime, on an emulated arm64 CPU"],
  ["a Durable Object", "this one. its SQLite is on the computer's disk"],
];

function page(name, n, first) {
  const rows = LEVELS.map(([what, note], i) =>
    `<li class="${i === 4 ? "here" : ""}"><b>level ${i + 1}</b><span>${what}</span><i>${note}</i></li>`).join("");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>you are two durable objects deep</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111; color: #eee; font: 16px/1.5 ui-monospace, Menlo, monospace; }
  main { width: min(680px, 92vw); padding: 40px 0; }
  h1 { font: 650 clamp(28px, 6vw, 44px)/1.1 -apple-system, Helvetica, Arial, sans-serif; letter-spacing: -1px; margin: 0 0 8px; }
  h1 em { font-style: normal; color: #e07a1f; }
  p { color: #999; margin: 0 0 28px; }
  ol { list-style: none; padding: 0; margin: 0 0 28px; }
  li { display: grid; grid-template-columns: 80px 1fr; gap: 0 12px; padding: 10px 14px; border-left: 3px solid #333; margin-left: calc(var(--d) * 22px); }
  li b { color: #666; font-weight: 500; grid-row: span 2; }
  li i { color: #777; font-style: normal; font-size: 13px; }
  li.here { border-color: #e07a1f; background: #1d1611; }
  li.here span { color: #e07a1f; }
  .n { font: 700 clamp(48px, 12vw, 88px)/1 ui-monospace, Menlo, monospace; letter-spacing: -3px; color: #e07a1f; }
  .top { display: inline-block; width: .5em; height: .58em; margin-left: 14px; vertical-align: baseline; transform-origin: 50% 100%; animation: wobble 1.1s ease-in-out infinite alternate; }
  .top .band { animation: spin .25s linear infinite; transform-origin: 13px 11px; }
  @keyframes wobble { from { transform: rotate(-7deg); } to { transform: rotate(7deg); } }
  @keyframes spin { 0% { transform: scaleX(1); } 50% { transform: scaleX(-1); } 100% { transform: scaleX(1); } }
  small { color: #666; }
</style>
<main>
  <h1>you are <em>two durable objects deep.</em></h1>
  <p>this page came from a Durable Object, inside workerd, inside Linux, inside a Durable Object.</p>
  <ol>${rows}</ol>
  <div class="n">visit #${n}<svg class="top" viewBox="0 0 26 30"><rect x="11.5" y="1" width="3" height="7" rx="1.5" fill="#e07a1f"/><path d="M2 11 Q13 5 24 11 Q22 18 13 29 Q4 18 2 11Z" fill="#e07a1f"/><path class="band" d="M3.5 13 Q13 9 22.5 13" stroke="#111" stroke-width="1.6" fill="none"/></svg></div>
  <small>the top is still spinning. first visit ${first} · object "${name}" · fork the computer and this counter forks with it</small>
</main>
<script>document.querySelectorAll("li").forEach((li, i) => li.style.setProperty("--d", i));</script>`;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const name = url.searchParams.get("name") ?? "counter";
    const stub = env.COUNTER.get(env.COUNTER.idFromName(name));
    if (url.pathname === "/spin") {
      const n = Math.min(Math.max(Number(url.searchParams.get("n")) || 1e6, 1), 2e6); // ~7 s two levels down; much more resets the object
      return Response.json({ n, x: await stub.spin(n) });
    }
    // HEAD is the preview proxy asking whether the server is up: not a visit.
    if (req.method === "HEAD") return new Response(null, { status: 204 });
    const { n, first } = await stub.visit();
    if ((req.headers.get("accept") ?? "").includes("text/html")) {
      return new Response(page(name, n, first), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response(
      `hello from a Durable Object (${name}),\n` +
        `running in workerd, on Linux, inside a Durable Object.\n\n` +
        `visit #${n} (first visit ${first})\n`,
      { headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  },
};
