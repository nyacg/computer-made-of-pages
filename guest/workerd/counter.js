// The inner Durable Object: a visit counter in its own SQLite, on the machine's disk.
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
}

export default {
  async fetch(req, env) {
    const name = new URL(req.url).searchParams.get("name") ?? "counter";
    const stub = env.COUNTER.get(env.COUNTER.idFromName(name));
    const { n, first } = await stub.visit();
    return new Response(
      `hello from a Durable Object (${name}),\n` +
        `running in workerd, on Linux, inside a Durable Object.\n\n` +
        `visit #${n} (first visit ${first})\n`,
      { headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  },
};
