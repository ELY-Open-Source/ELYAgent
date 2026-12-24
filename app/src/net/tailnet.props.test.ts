import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Core } from "./core";
import { Failed } from "./core";
import { connectMobileMachines, MOBILE_LINK_KEY } from "./mobile";
import type { MobileTailnet, TailnetSnapshot } from "./tailscale";
import { tally } from "../tally";

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((done) => setTimeout(done, 0));
};
const IDS = ["a", "b", "c"];

test("I55 property: once any directory request is answered 401, no reply still in flight brings a machine back or dials one", async () => {
  const revoked = tally("the 401 after machines were listed", "machines listed after the 401");
  await forAll(150, async (rng, log) => {
    const waiting: ((r: Response) => void)[] = [];
    let dials = 0;
    const conn = connectMobileMachines(() => {}, {
      storage: { getItem: async () => JSON.stringify({ via: "cloudflare", url: "https://hub.test", id: "phone", token: "t" }), setItem: async () => {} },
      tailnet: { available: () => false } as MobileTailnet,
      pollMs: 3_600_000,
      watchLifecycle: false,
      dial: () => () => (dials++, new Promise(() => {})),
      fetch: () => new Promise((done) => waiting.push(done)),
    });
    await settle();
    for (let i = rng.int(1, 5); i > 0; i--) conn.refresh(true);
    const cut = rng.int(0, waiting.length - 1);
    for (let n = 0; waiting.length; n++) {
      const reply = waiting.splice(rng.int(0, waiting.length - 1), 1)[0];
      const ids = IDS.filter(() => rng.int(0, 2) > 0);
      const before = dials;
      const [had, was] = [IDS.some((id) => conn.coreFor(id) !== null), conn.revoked()];
      log.push(n === cut ? "401" : ids.join("") || "-");
      const response = new Response(JSON.stringify(ids.map((id) => ({ id, name: id, online: true }))), { status: n === cut ? 401 : 200 });
      reply(response);
      await settle();
      if (n < cut) continue;
      expect([conn.revoked(), IDS.filter((id) => conn.coreFor(id) !== null), dials]).toEqual([true, [], before]);
      revoked.saw("the 401 after machines were listed", had && !was && conn.revoked());
      revoked.saw("machines listed after the 401", was && response.bodyUsed && ids.length > 0);
    }
    conn.dispose();
  });
  revoked.all();
}, 120_000);

test("I55 property: over Tailscale, Starting keeps the machines and their Cores of the same login; the link counts as online only once saved, a failed first save rejects getLink with io and the next answer saves; an answer older than one that landed changes and saves nothing, the first from the node aside", async () => {
  const seen = tally("Starting with machines kept", "another login", "a failed first save told to getLink", "saved after a failed save", "an older answer after a newer one", "an older getLink answer", "the first from the node after a later request failed");
  await forAll(200, async (rng, log) => {
    const data = new Map<string, string>();
    let full = false;
    let failures = 0;
    type Ask = { seq: number; link: { result?: unknown; error?: unknown } | null; answer: (s: TailnetSnapshot | null) => void };
    const asks: Ask[] = [];
    let link: Ask["link"] = null;
    let seq = 0;
    const snap = (o: Partial<TailnetSnapshot>): TailnetSnapshot => ({ state: "", online: false, expired: false, login: "", authUrl: "", machines: [], instance: 1, port: 41, token: "k", ...o });
    const conn = connectMobileMachines(() => {}, {
      storage: {
        getItem: async () => null,
        setItem: async (k, v) => {
          if (full) throw (failures++, new Error("disk full"));
          data.set(k, v);
        },
      },
      tailnet: {
        available: () => true,
        start: async () => snap({}),
        login: async () => ({ online: false, authUrl: "https://login.test", login: "", instance: 1, port: 41, token: "k" }),
        status: () => new Promise((resolve, reject) => asks.push({ seq: ++seq, link, answer: (s) => (s ? resolve(s) : reject(new Error("node down"))) })),
        resume: async () => snap({}),
        stop: async () => {},
      },
      pollMs: 3_600_000,
      watchLifecycle: false,
      dial: () => () => new Promise(() => {}),
    });
    await conn.setLink({ via: "tailscale" });
    await settle();
    let heard = false;
    /** The latest request the node answered or failed. */
    let newest = 0;
    let [landed, online, expired, saved, login] = [0, false, false, false, ""];
    let cores = new Map<string, Core>();
    for (let step = 0; step < 22; step++) {
      const op = rng.int(0, 5);
      const was = { cores: new Map(IDS.map((id) => [id, conn.coreFor(id)])), state: conn.connState(), stored: data.has(MOBILE_LINK_KEY) };
      let said: { ask: Ask; late: boolean; starting: boolean; online: string[] } | null = null;
      if (op === 0) {
        conn.refresh(true);
        log.push("refresh");
      } else if (op === 1) {
        const mine: NonNullable<Ask["link"]> = (link = {});
        conn.getLink().then((r) => (mine.result = r), (e: unknown) => (mine.error = e));
        await settle();
        link = null;
        log.push("getLink");
      } else if (asks.length) {
        const ask = asks.splice(rng.int(0, asks.length - 1), 1)[0];
        full = rng.int(0, 2) === 0;
        const kind: string = rng.pick(["running", "running", "running", "starting", "starting", "expired", "down", ...(heard ? [] : ["down", "down"])]);
        const as = rng.int(0, 5) === 0 ? "other@x" : "me@x";
        const machines = IDS.filter(() => rng.bool()).map((id) => ({ id, name: id, online: rng.int(0, 2) > 0 }));
        const fresh = ask.seq > landed || (!heard && kind !== "down");
        heard ||= kind !== "down";
        log.push(`#${ask.seq} ${kind} ${as}${full ? " full" : ""} ${machines.map((m) => m.id + (m.online ? "" : "-")).join(" ")}`);
        said = { ask, late: ask.seq < newest, starting: kind === "starting", online: kind === "running" ? machines.filter((m) => m.online).map((m) => m.id) : [] };
        newest = Math.max(newest, ask.seq);
        ask.answer(kind === "down" ? null : snap({ online: kind === "running", expired: kind === "expired", login: as, machines: kind === "running" ? machines : [] }));
        await settle();
        let io = false;
        if (fresh) {
          landed = Math.max(landed, ask.seq);
          online = kind === "running";
          if (kind !== "down") expired = kind === "expired";
          if (kind === "expired" || (kind !== "down" && login !== "" && login !== as)) cores = new Map();
          if (kind === "expired") login = "";
          else if (kind === "running" || (kind === "starting" && login !== "")) login = as;
          if (kind === "running") {
            io = full && !saved;
            saved ||= !full;
            const shown = machines.filter((m) => m.online || cores.has(m.id)).map((m) => m.id);
            for (const id of shown) if (cores.has(id)) expect(conn.coreFor(id)).toBe(cores.get(id));
            cores = new Map(shown.map((id) => [id, conn.coreFor(id)!]));
          }
        }
        if (ask.link) {
          if (io) expect(ask.link.error instanceof Failed && ask.link.error.failure.kind).toBe("io");
          else expect(ask.link.result).toMatchObject({ online: online && saved, expired });
        }
      }
      await settle();
      expect(data.has(MOBILE_LINK_KEY)).toBe(saved);
      expect(conn.expired()).toBe(expired);
      expect(conn.machines().map((m) => m.machine.id)).toEqual([...cores.keys()]);
      for (const id of IDS) expect(conn.coreFor(id)).toBe(cores.get(id) ?? null);
      if (!said) continue;
      const { ask, late, starting, online: named } = said;
      const ignored = late && named.some((id) => conn.coreFor(id) === null);
      seen.saw("Starting with machines kept", starting && was.state === "open" && conn.connState() === "reconnecting" && conn.machines().length);
      seen.saw("another login", IDS.some((id) => was.cores.get(id) && conn.coreFor(id) && conn.coreFor(id) !== was.cores.get(id)));
      seen.saw("a failed first save told to getLink", ask.link?.error);
      seen.saw("saved after a failed save", !was.stored && data.has(MOBILE_LINK_KEY) && failures > 0);
      seen.saw("an older answer after a newer one", ignored);
      seen.saw("an older getLink answer", ignored && ask.link?.result);
      seen.saw("the first from the node after a later request failed", late && named.some((id) => !was.cores.get(id) && conn.coreFor(id)));
    }
    conn.dispose();
  });
  seen.all();
}, 120_000);
