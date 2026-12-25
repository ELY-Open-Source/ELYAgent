import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Machine } from "../protocol/Machine";
import { tally } from "../tally";
import { Core } from "./core";
import { FakeCore, until } from "./core.fake";
import { connectMachines } from "./machines";
import { connectMobileMachines, MOBILE_LINK_KEY } from "./mobile";
import { jsonResponse, MemoryStorage } from "./mobile.fake";
import type { MobileTailnet } from "./tailscale";

const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
};

test("B752 property: whatever order the directory and the dials come in, each wait doubles from 0.5 s up to 8 s, or 60 s while the directory says the machine is offline, and a machine back online is dialled at once, `setAway` dropping no link that is up", async () => {
  const seen = tally("a wait over 8 s", "a wait of 60 s", "back online during a wait", "back online with the link up", "back online during a dial", "a full sync resets the wait");
  let capped = 0;
  await forAll(300, async (rng, log) => {
    const fake = new FakeCore();
    let dials = 0;
    /** Dials since the last full sync or return online. */
    let tries = 0;
    let answer = null as ((up: boolean) => void) | null;
    let waiting = null as { ms: number; end: () => void } | null;
    const core = new Core(
      () => {
        dials++;
        tries++;
        return new Promise((resolve, reject) => (answer = (up) => (up ? resolve(fake.dial()) : reject(new Error("offline")))));
      },
      (ms) => new Promise((end) => (waiting = { ms, end })),
      1e9,
    );
    let online = true;
    // Half the cases are a machine that stays offline and hardly ever answers.
    const long = rng.bool();
    void core.run();
    for (let step = 0; step < 40; step++) {
      const op = long && step < 30 ? (["offline", "dial", "wait"] as const)[step ? 2 - (step % 2) : 0] : rng.pick(["online", "offline", "dial", "dial", "wait", "wait", "cut"]);
      const before = { dials, wait: waiting, dialling: answer !== null, listed: core.listed() };
      if (op === "online" || op === "offline") {
        const back = op === "online" && !online;
        online = op === "online";
        log.push(op);
        if (back) tries = 0;
        core.setAway(!online);
        await settle();
        if (back) {
          if (before.wait) {
            expect(dials).toBe(before.dials + 1);
            waiting = null;
          } else expect([dials, core.listed()]).toEqual([before.dials, before.listed]);
          seen.saw("back online during a wait", before.wait && dials > before.dials);
          seen.saw("back online with the link up", before.listed && core.listed());
          seen.saw("back online during a dial", before.dialling && dials === before.dials);
        } else expect(dials).toBe(before.dials);
      } else if (op === "dial" && answer) {
        const up = rng.int(0, long ? 29 : 4) === 0;
        log.push(up ? "answers" : "fails");
        const reply: (up: boolean) => void = answer;
        answer = null;
        const [n, longest] = [tries, online ? 8_000 : 60_000];
        reply(up);
        if (up) {
          await until(() => core.listed());
          tries = 0;
          continue;
        }
        await settle();
        const now = waiting as { ms: number } | null;
        // A dial that began before the machine came back does not count: the next goes out at once.
        expect([now?.ms ?? 0, dials]).toEqual(n ? [Math.min(500 * 2 ** (n - 1), longest), before.dials] : [0, before.dials + 1]);
        seen.saw("a wait over 8 s", now && now.ms > 8_000);
        seen.saw("a wait of 60 s", now?.ms === 60_000);
        if (now?.ms === 60_000) capped++;
      } else if (op === "wait" && waiting) {
        log.push("waited");
        waiting.end();
        waiting = null;
        await settle();
        expect(dials).toBe(before.dials + 1);
      } else if (op === "cut" && core.listed()) {
        log.push("cut");
        fake.cut(0);
        await until(() => answer !== null);
        expect([dials, waiting]).toEqual([before.dials + 1, null]);
        seen.saw("a full sync resets the wait", before.listed && dials > before.dials);
      }
    }
    core.close();
  });
  seen.all();
  expect(capped >= 300).toBe(true);
}, 120_000);

test("B752: on the desktop and on a phone, over Cloudflare or Tailscale, a machine the directory says is offline is dialled up to 60 s apart, at once when it is back online, and up to 8 s apart while online", async () => {
  const real = globalThis.setTimeout;
  const waits: number[] = [];
  let holdAt = 0;
  // Waits pass at once, except the one the step holds.
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    const wait = ms >= 500 && Number.isInteger(Math.log2(ms / 500)) || ms === 60_000;
    if (wait) waits.push(ms);
    return real(run, wait ? (ms >= holdAt ? 3_600_000 : 0) : ms);
  }) as typeof setTimeout;
  try {
    for (const kind of ["desktop", "phone, Cloudflare", "phone, Tailscale"]) {
      let machine: Machine = { id: "ely-p", name: "p", online: true };
      let dials = 0;
      const dial = () => async () => {
        dials++;
        throw new Error("offline");
      };
      const snap = async () => ({ state: "Running", online: true, expired: false, login: "me@x", authUrl: "", machines: [machine], instance: 1, port: 41, token: "k" });
      const storage = new MemoryStorage();
      storage.data.set(MOBILE_LINK_KEY, JSON.stringify(kind.endsWith("Tailscale") ? { via: "tailscale" } : { via: "cloudflare", url: "https://hub.test", id: "phone", token: "t" }));
      holdAt = 8_000;
      waits.length = 0;
      const conn =
        kind === "desktop"
          ? connectMachines(() => {}, { local: new FakeCore().dial, dial, list: async () => [{ id: "local", name: "here", online: true }, machine] })
          : connectMobileMachines(() => {}, {
              storage,
              tailnet: { available: () => true, start: snap, status: snap, resume: snap, stop: async () => {} } as unknown as MobileTailnet,
              pollMs: 3_600_000,
              watchLifecycle: false,
              dial,
              fetch: async () => jsonResponse(200, [machine]),
            });
      const held = async (ms: number) => {
        await until(() => waits.at(-1) === ms);
        await settle();
      };
      await held(8_000);
      const say = async (online: boolean) => {
        machine = { ...machine, online };
        conn.refresh(true);
        await settle();
        await settle();
      };
      await say(false);
      expect([kind, dials]).toEqual([kind, 5]);
      holdAt = 0;
      await say(true);
      expect([kind, dials]).toEqual([kind, 6]);
      expect(waits.at(-1)).toBe(500);
      await say(false);
      await say(true);
      expect([kind, dials]).toEqual([kind, 7]);
      await say(false);
      const core = conn.coreFor("ely-p")!;
      holdAt = 60_000;
      core.reconnect();
      await held(60_000);
      expect([kind, waits.slice(-8)]).toEqual([kind, [500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]]);
      core.close();
      if ("local" in conn) conn.local.close();
      else conn.dispose();
    }
  } finally {
    globalThis.setTimeout = real;
  }
}, 60_000);
