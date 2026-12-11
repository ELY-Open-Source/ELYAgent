import { DurableObject } from "cloudflare:workers";

interface Env {
  HUB: DurableObjectNamespace<Hub>;
  HUB_SECRET?: string;
}

export class Hub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (at INTEGER NOT NULL)");
  }

  hit(): number {
    this.ctx.storage.sql.exec("INSERT INTO hits (at) VALUES (?)", Date.now());
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM hits").one().n;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.HUB_SECRET) {
      console.error("HUB_SECRET is not set");
      return new Response("HUB_SECRET is not set", { status: 500 });
    }
    if (request.headers.get("authorization") !== `Bearer ${env.HUB_SECRET}`) {
      return new Response("unauthorized", { status: 401 });
    }
    const hits = await env.HUB.getByName("hub").hit();
    return Response.json({ ok: true, hits });
  },
} satisfies ExportedHandler<Env>;
