import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Machine } from "../protocol/Machine";
import { fallbackSelection, type MachineSessions } from "../tree/model";
import { Failed } from "./core";
import { connectMobileMachines, MOBILE_LINK_KEY, type MobileStorage } from "./mobile";
import type { MobileTailnet, TailnetSnapshot } from "./tailscale";

const tick = () => new Promise((done) => setTimeout(done, 0));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

class Store implements MobileStorage {
  data = new Map<string, string>();
  fail = false;
  async getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  async setItem(key: string, value: string) {
    if (this.fail) throw new Error("disk full");
    this.data.set(key, value);
  }
}

const never: MobileTailnet = {
  available: () => false,
  start: () => Promise.reject(new Error("no tailnet")),
  login: () => Promise.reject(new Error("no tailnet")),
  status: () => Promise.reject(new Error("no tailnet")),
  resume: () => Promise.reject(new Error("no tailnet")),
  stop: async () => {},
};

test("I55 property: a directory reply under the current link applies unless a later request's reply landed first (V75), a revocation answering any request sticks until the next setLink, and a failed save surfaces and keeps the saved link's token", async () => {
  await forAll(200, async (rng, log) => {
    const store = new Store();
    store.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "cloudflare", url: "https://hub.test", id: "phone", token: "t0" }));
    type Req = { settle: (r: Response) => void; done: boolean; seq: number; gen: number };
    const reqs: Req[] = [];
    let tokens = 0;
    const wrong: string[] = [];
    const conn = connectMobileMachines(() => {}, {
      storage: store,
      tailnet: never,
      pollMs: 3_600_000,
      watchLifecycle: false,
      dial: () => () => new Promise(() => {}),
      fetch: (url, init) => {
        if (url.endsWith("/api/pair")) return Promise.resolve(json(200, { kind: "device", id: "phone", token: `t${++tokens}` }));
        const token = String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
        const stored = JSON.parse(store.data.get(MOBILE_LINK_KEY)!).token;
        if (token !== stored) wrong.push(`${token} while ${stored} is saved`);
        return new Promise((resolve) => reqs.push({ settle: resolve, done: false, seq: 0, gen: 0 }));
      },
    });
    let gen = 0;
    let seq = 0;
    let landed = 0;
    let revoked = false;
    let directory: string[] = [];
    let token = "t0";
    let seen = 0;
    const number = () => {
      for (; seen < reqs.length; seen++) {
        reqs[seen].seq = ++seq;
        reqs[seen].gen = gen;
      }
    };
    await conn.getLink();
    await tick();
    number();
    for (let step = 0; step < 25; step++) {
      const op = rng.int(0, 4);
      if (op === 0) {
        const before = reqs.length;
        conn.refresh(true);
        expect(reqs.length - before).toBe(revoked ? 0 : 1);
        log.push("refresh");
      } else if (op === 1 || op === 2) {
        const open = reqs.filter((r) => !r.done);
        if (!open.length) continue;
        const r = rng.pick(open);
        r.done = true;
        const live = r.gen === gen && !revoked;
        const kind = rng.int(0, 9);
        if (kind === 0) {
          r.settle(json(401, {}));
          if (live) {
            revoked = true;
            directory = [];
          }
          log.push(`401 #${r.seq}`);
        } else if (kind === 1) {
          r.settle(json(500, {}));
          if (live && r.seq > landed) landed = r.seq;
          log.push(`500 #${r.seq}`);
        } else {
          const list: Machine[] = ["a", "b", "c"].filter(() => rng.bool()).map((id) => ({ id, name: id, online: rng.bool() }));
          r.settle(json(200, list));
          if (live && r.seq > landed) {
            directory = list.map((m) => m.id);
            landed = r.seq;
          }
          log.push(`list #${r.seq} ${list.map((m) => m.id).join("")}`);
        }
      } else if (op === 3) {
        store.fail = rng.int(0, 3) === 0;
        let failed: unknown = null;
        await conn.setLink({ via: "cloudflare", url: "https://hub.test", code: "WK234567" }).catch((e) => (failed = e));
        if (store.fail) {
          expect(failed instanceof Failed && failed.failure.kind === "io").toBe(true);
          log.push("setLink failed save");
        } else {
          expect(failed).toBe(null);
          token = `t${tokens}`;
          gen += 1;
          revoked = false;
          directory = [];
          log.push("setLink");
        }
        store.fail = false;
      } else {
        let failed = false;
        await conn.getLink().catch(() => (failed = true));
        expect(failed).toBe(false);
      }
      for (let i = 0; i < 4; i++) await tick();
      number();
      expect(conn.revoked()).toBe(revoked);
      expect(conn.connState() === "revoked").toBe(revoked);
      expect(conn.machines().map((m) => m.machine.id)).toEqual(directory);
      expect(JSON.parse(store.data.get(MOBILE_LINK_KEY)!).token).toBe(token);
      expect(wrong).toEqual([]);
    }
    conn.dispose();
  });
}, 120_000);

test("I55 property: Tailscale status and resume answers land in any order; a snapshot from a helper instance never seen lands, one from a replaced instance never does, the newest instance's answers and failures go by start number (V75)", async () => {
  await forAll(200, async (rng, log) => {
    const store = new Store();
    store.data.set(MOBILE_LINK_KEY, JSON.stringify({ via: "tailscale" }));
    type Req = { kind: "status" | "resume"; seq: number; helper: number; settle: ((ok: boolean, ids: string[], expired: boolean) => void) | null; done: boolean };
    const reqs: Req[] = [];
    let native = 1;
    const snap = (helper: number, ids: string[], expired: boolean): TailnetSnapshot =>
      ({ state: "Running", online: !expired, expired, login: "me@x", authUrl: "", port: 42000 + helper, token: `k${helper}`, machines: ids.map((id) => ({ id, name: id, online: true })) }) as TailnetSnapshot;
    const pending = (req: Req) =>
      new Promise<TailnetSnapshot>((resolve, reject) => (req.settle = (ok, ids, expired) => (ok ? resolve(snap(req.helper, ids, expired)) : reject(new Error("status down")))));
    let resuming: Req | null = null;
    const tailnet: MobileTailnet = {
      available: () => true,
      start: async () => snap(1, ["a"], false),
      login: () => Promise.reject(new Error("no login")),
      status: () => {
        const req = reqs[reqs.length - 1];
        req.helper = native;
        return pending(req);
      },
      resume: () => {
        resuming!.helper = ++native;
        return pending(resuming!);
      },
      stop: async () => {},
    };
    const conn = connectMobileMachines(() => {}, { storage: store, tailnet, pollMs: 3_600_000, watchLifecycle: false, dial: () => () => new Promise(() => {}) });
    for (let i = 0; i < 8; i++) await tick();
    let seq = 0;
    let landed = 0;
    let directory = ["a"];
    const seen = new Set([1]);
    let newest = 1;
    expect(conn.machines().map((m) => m.machine.id)).toEqual(directory);
    for (let step = 0; step < 25; step++) {
      const op = rng.int(0, 3);
      if (op === 0) {
        reqs.push({ kind: "status", seq: ++seq, helper: 0, settle: null, done: false });
        conn.refresh(true);
        log.push(`status #${seq}`);
      } else if (op === 1 && !resuming) {
        resuming = { kind: "resume", seq: ++seq, helper: 0, settle: null, done: false };
        reqs.push(resuming);
        void conn.resume();
        log.push(`resume #${seq}`);
      } else {
        const open = reqs.filter((r) => !r.done && r.settle);
        if (!open.length) continue;
        const r = rng.pick(open);
        r.done = true;
        const ok = rng.int(0, 4) > 0;
        const expired = rng.int(0, 4) === 0;
        const ids = ["a", "b", "c"].filter(() => rng.bool());
        r.settle!(ok, ids, expired);
        if (ok && !seen.has(r.helper)) {
          seen.add(r.helper);
          newest = r.helper;
          landed = Math.max(landed, r.seq);
          directory = expired ? [] : ids;
        } else if ((!ok || r.helper === newest) && r.seq > landed) {
          landed = r.seq;
          if (ok) directory = expired ? [] : ids;
        }
        if (r.kind === "resume") resuming = null;
        log.push(`${r.kind} #${r.seq} helper ${r.helper} ${ok ? (expired ? "expired" : ids.join("") || "-") : "failed"}`);
      }
      for (let i = 0; i < 6; i++) await tick();
      expect(conn.machines().map((m) => m.machine.id)).toEqual(directory);
    }
    conn.dispose();
  });
}, 120_000);

test("I55 property: a Tailscale link is saved only once its login is online, and a failed save surfaces without saving", async () => {
  await forAll(100, async (rng, log) => {
    const store = new Store();
    const snap = (): TailnetSnapshot => ({ online: false, login: "", port: 0, token: "", machines: [], expired: false }) as unknown as TailnetSnapshot;
    const tailnet: MobileTailnet = {
      available: () => true,
      start: async () => snap(),
      status: async () => snap(),
      resume: async () => snap(),
      stop: async () => {},
      login: async () => {
        const online = rng.bool();
        log.push(`login ${online ? "online" : "pending"}`);
        return { online, login: online ? "me@x" : "", authUrl: online ? "" : "https://login.test", port: online ? 41 : 0, token: online ? "k" : "" } as never;
      },
    };
    const conn = connectMobileMachines(() => {}, { storage: store, tailnet, pollMs: 3_600_000, watchLifecycle: false, dial: () => () => new Promise(() => {}) });
    let saved = false;
    for (let step = 0; step < 4; step++) {
      store.fail = rng.int(0, 3) === 0;
      const before = log.length;
      let failed: unknown = null;
      await conn.setLink({ via: "tailscale" }).catch((e) => (failed = e));
      const online = log[before] === "login online";
      if (online && store.fail) expect(failed instanceof Failed && failed.failure.kind === "io").toBe(true);
      else expect(failed).toBe(null);
      if (online && !store.fail) saved = true;
      store.fail = false;
      expect(store.data.has(MOBILE_LINK_KEY)).toBe(saved);
    }
    conn.dispose();
  });
}, 120_000);

test("I55 property: a selection stays while its machine is listed, online or not, with the session in its list, and clears once either leaves", async () => {
  await forAll(300, (rng) => {
    const groups: MachineSessions[] = ["a", "b", "c"]
      .filter(() => rng.bool())
      .map((id) => ({ machine: { id, name: id, online: rng.bool() }, sessions: ["s1", "s2"].filter(() => rng.bool()).map((s) => ({ id: s, workers: [] }) as never) }));
    const current = { machine: rng.pick(["a", "b", "c"]), session: rng.pick(["s1", "s2"]), thread: "main" };
    const listed = groups.some((g) => g.machine.id === current.machine && g.sessions.some((s) => s.id === current.session));
    expect(fallbackSelection(groups, current)).toEqual(listed ? current : null);
  });
});
