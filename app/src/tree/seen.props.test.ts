import { batch, signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { Session } from "../protocol/Session";
import type { ThreadSelection } from "./model";
import { markSeen } from "./seen";

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
const at = (session: string, thread: string): ThreadSelection => ({ machine: "m", session, thread });

test("I64 property: seen is written exactly while the pushed main thread holding an unread turn end is on screen with Core's list in, one write at a time, and asked for again once it can be after a failure (B230, B231, B235, B236, B552, B558)", async () => {
  type Held = "not on screen" | "another thread pushed" | "the end not read yet" | "Core away";
  const seen = tally("written", "failed, then asked again", "a newer end while one is written", "not on screen", "another thread pushed", "the end not read yet", "Core away", "on a phone", "on a desktop");
  await forAll(300, async (rng, log) => {
    const desktop = rng.bool();
    const session = signal({ id: "s", ended: 0, seen: 0 } as Session);
    const last = signal<number | null>(null);
    const thread = signal("main");
    const pushed = signal<ThreadSelection | null>(at("s", "main"));
    const flags = { settings: signal(false), window: signal(true), active: signal(true), detail: signal(true), open: signal(true), listed: signal(true) };
    const names = Object.keys(flags) as (keyof typeof flags)[];
    const writes: { seen: number; settle: (ok: boolean) => void }[] = [];
    const may = () => {
      const { ended = 0, seen = 0 } = session();
      const p = pushed();
      const screen = !flags.settings() && (desktop ? flags.window() : flags.active() && flags.detail() && thread() === "main");
      return ended > seen && (last() ?? 0) >= ended && p?.session === "s" && p.thread === "main" && screen && flags.open() && flags.listed() ? ended : null;
    };
    let was: number | null = null;
    /** The one thing that held a write back after the last step. */
    let held: Held | null = null;
    /** Every end `update` was asked to mark, in order. */
    const asked: number[] = [];
    markSeen({
      desktop,
      main: () => at("s", "main"),
      session,
      last,
      thread,
      pushed,
      settingsOpen: flags.settings,
      windowVisible: flags.window,
      appActive: flags.active,
      detailOpen: flags.detail,
      ready: () => flags.open() && flags.listed(),
      update: (to, change) => {
        expect([to.thread, change.seen]).toEqual(["main", may()]);
        expect(writes.some((w) => w.seen === change.seen)).toBe(false);
        asked.push(change.seen);
        return new Promise((resolve, reject) => writes.push({ seen: change.seen, settle: (ok) => (ok ? resolve(null) : reject(new Error("offline"))) }));
      },
    });
    for (let step = 0; step < 40; step++) {
      const op = rng.int(0, 6);
      const before = asked.length;
      if (op <= 1) {
        const off = names.filter((n) => flags[n]() === (n === "settings"));
        const name = rng.pick(off.length && rng.bool() ? off : names);
        flags[name].set(!flags[name]());
        log.push(`${name}=${flags[name]()}`);
      } else if (op === 2) {
        thread.set(rng.pick(["main", "dev"]));
        log.push(`thread ${thread()}`);
      } else if (op === 3) {
        pushed.set(rng.pick([null, at("s", "main"), at("s", "main"), at("s", "dev"), at("t", "main")]));
        log.push(`pushed ${JSON.stringify(pushed())}`);
      } else if (op === 4) {
        session.set({ ...session(), ended: (session().ended ?? 0) + 1 });
        log.push(`ended ${session().ended}`);
      } else if (op === 5) {
        last.set(rng.pick([null, 0, session().ended ?? 0, session().ended ?? 0, (session().ended ?? 0) + 1]));
        log.push(`last ${last()}`);
      } else if (writes.length) {
        const w = writes.splice(rng.int(0, writes.length - 1), 1)[0];
        const ok = rng.bool();
        log.push(`${ok ? "wrote" : "failed"} ${w.seen}`);
        if (ok) session.set({ ...session(), seen: Math.max(session().seen ?? 0, w.seen) });
        w.settle(ok);
      }
      await settle();
      const now = may();
      if (now !== null && now !== was) expect(writes.some((w) => w.seen === now)).toBe(true);
      was = now;
      const wrote = asked.length > before;
      const end = asked[asked.length - 1];
      seen.saw("written", wrote);
      seen.saw("failed, then asked again", wrote && asked.indexOf(end) < asked.length - 1);
      seen.saw("a newer end while one is written", wrote && writes.some((w) => w.seen < end));
      seen.saw("on a desktop", wrote && !(flags.active() && flags.detail() && thread() === "main"));
      seen.saw("on a phone", wrote && !flags.window());
      if (held) seen.saw(held, wrote);
      held = null;
      if (now === null && (session().ended ?? 0) > (session().seen ?? 0)) {
        const p = pushed();
        const away = !flags.open() || !flags.listed();
        const here = p?.session === "s" && p.thread === "main";
        const got = (last() ?? 0) >= (session().ended ?? 0);
        const screen = !flags.settings() && (desktop ? flags.window() : flags.active() && flags.detail() && thread() === "main");
        const why = ([away && "Core away", !here && "another thread pushed", !got && "the end not read yet", !screen && "not on screen"] as (Held | false)[]).filter((w) => w !== false);
        if (why.length === 1) held = why[0];
      }
    }
    // Whatever failed is written once everything has gone away and come back.
    for (const w of writes.splice(0)) w.settle(false);
    await settle();
    flags.open.set(false);
    session.set({ ...session(), ended: (session().seen ?? 0) + 1 });
    batch(() => {
      last.set(session().ended ?? 0);
      thread.set("main");
      pushed.set(at("s", "main"));
      flags.settings.set(false);
      for (const n of ["window", "active", "detail", "listed"] as const) flags[n].set(true);
    });
    flags.open.set(true);
    expect(writes.map((w) => w.seen)).toEqual([session().ended]);
    writes.splice(0)[0].settle(false);
    await settle();
    flags.open.set(false);
    flags.open.set(true);
    expect(writes.map((w) => w.seen)).toEqual([session().ended]);
  });
  seen.all();
});
