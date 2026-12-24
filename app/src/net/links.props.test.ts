import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import { tally } from "../tally";
import { Core, type Link, VERSION } from "./core";
import { FakeCore, session, until } from "./core.fake";

const settle = () => new Promise((done) => setTimeout(done, 0));

/** A link whose frames reach the reader the moment they are sent, so one can come together with the drop of its link. */
class Wire implements Link {
  frames: string[] = [];
  reader: { done: (frame: string | null) => void; fail: (e: Error) => void } | null = null;
  asked: string[] = [];
  hung = 0;
  mode: "answers" | "waits" | "hangs" | "throws" | "rejects" = "answers";
  constructor(private closes: boolean) {
    this.send({ type: "hello", version: VERSION });
  }

  send(frame: unknown): void {
    const text = JSON.stringify(frame);
    if (this.reader) this.take().done(text);
    else this.frames.push(text);
  }

  take() {
    const reader = this.reader!;
    this.reader = null;
    return reader;
  }

  read(): Promise<string | null> {
    if (this.frames.length) return Promise.resolve(this.frames.shift()!);
    return new Promise((done, fail) => (this.reader = { done, fail }));
  }

  write(data: string): Promise<void> {
    const { id, method } = JSON.parse(data) as { id: number; method: string };
    if (this.mode === "throws") throw new Error("write threw");
    if (this.mode === "rejects") return Promise.reject(new Error("write refused"));
    this.asked.push(method);
    if (this.mode === "hangs") return new Promise(() => void this.hung++);
    if (this.mode === "answers") this.send({ type: "reply", id, reply: { method, result: method === "sessions.list" ? { sessions: [], more: false } : [] } });
    return Promise.resolve();
  }

  close(): void {
    if (this.closes && this.reader) this.take().done(null);
  }
}

const ENDS = ["the other side ends it", "its read fails", "an unusable frame comes", "the app reconnects", "the app closes"] as const;
/** What the client says of each end, but for one the other side makes, which it does not explain. */
const SAYS = [/read failed: Error: reset/, /unusable frame/, /connection dropped/];

const WRITES = [["waits", 0], ...(["waits", "hangs", "throws", "rejects"] as const).flatMap((mode) => [1, 2].map((n) => [mode, n] as const))] as const;

test("I53 (B533, B534, B546): when a link ends, the calls still out fail, the app dials again unless it closed, and a frame that comes as the app drops the link is not taken in", async () => {
  let cases = 0;
  const met = tally("a hung write ended", "a call without an answer ended", "a write that failed at once", "a frame that came with the drop let go", "a read left open behind", "dialled again", "closed for good");
  const said: string[] = [];
  const { warn, error } = console;
  console.warn = console.error = (...line: unknown[]) => void said.push(line.join(" "));
  try {
    for (const ending of ENDS) for (const [closes, late] of ending.startsWith("the app") ? [[true, false], [false, false], [true, true]] : ending === "an unusable frame comes" ? [[true, false], [true, true]] : [[true, false]]) for (const [mode, calls] of WRITES) {
      cases++;
      const what = `${ending}, closing ends the read ${closes}, writes ${mode}, calls ${calls}, a frame with it ${late}`;
      const wires: Wire[] = [];
      const core = new Core(async () => {
        wires.push(new Wire(closes));
        return wires[wires.length - 1];
      }, async () => {});
      said.length = 0;
      const run = core.run();
      await until(() => core.listed() && wires[0].asked.includes("automations.list") && wires[0].reader !== null);
      const wire = wires[0];
      wire.mode = mode;
      const outcomes: string[] = [];
      for (let i = 0; i < calls; i++) void core.call("sessions.list", {}).then(() => outcomes.push("answered"), (e: Error) => outcomes.push(e.message));
      await settle();
      const early = outcomes.length;
      expect([what, early, wire.hung]).toEqual([what, mode === "throws" || mode === "rejects" ? calls : 0, mode === "hangs" ? calls : 0]);
      const frame = { type: "automations", automations: [{ id: "late", next: 1 }] };
      const ours = ending === "the app reconnects" || ending === "the app closes";
      if (ours && late) wire.send(frame);
      if (ending === "the other side ends it") wire.take().done(null);
      else if (ending === "its read fails") wire.take().fail(new Error("reset"));
      else if (ending === "an unusable frame comes") {
        if (late) wire.frames.push(JSON.stringify(frame));
        wire.send({ type: "nonsense" });
      } else if (ending === "the app reconnects") core.reconnect();
      else core.close();
      const closed = ending === "the app closes";
      if (closed) await run;
      else await until(() => wires.length === 2 && core.listed());
      await settle();
      expect([what, SAYS.map((why) => said.filter((l) => why.test(l)).length)]).toEqual([what, [Number(ending === "its read fails"), Number(ending === "an unusable frame comes"), Number(ours)]]);
      expect([what, outcomes]).toEqual([what, Array(calls).fill(mode === "throws" ? "write threw" : mode === "rejects" ? "write refused" : "core: connection closed")]);
      expect([what, core.automations()]).toEqual([what, []]);
      expect([what, wires.length]).toEqual([what, closed ? 1 : 2]);
      met.saw("a hung write ended", wire.hung > 0 && outcomes.length === wire.hung);
      met.saw("a call without an answer ended", wire.hung === 0 && early === 0 && outcomes.length > 0);
      met.saw("a write that failed at once", early > 0);
      met.saw("a frame that came with the drop let go", late && ours && core.automations().length === 0);
      met.saw("a read left open behind", wire.reader !== null);
      met.saw("dialled again", wires.length === 2);
      met.saw("closed for good", wires.length === 1);
      core.close();
      // What closing it says comes before the next case.
      await settle();
    }
  } finally {
    Object.assign(console, { warn, error });
  }
  // Two ends that take the open read, one that also may bring a frame, and two of the app's own; each with 9 kinds of calls.
  expect(cases).toBe((1 + 1 + 2 + 3 + 3) * 9);
  met.all();
}, 120_000);

test("I53 (B168, B553): when two session lists overlap, a session made between them stays, a deleted one does not come back, no session goes back to an older state, and a change shows as soon as it is answered", async () => {
  const met = tally("a list older than the other landed last", "a session made between the lists kept", "a deleted one named by a later answer", "a change shown before any push");
  const QUIET = 777_777;
  const real = globalThis.setTimeout;
  let probe: (() => void) | null = null;
  // The silence that makes the app list again is let pass by hand.
  globalThis.setTimeout = ((run: () => void, ms?: number) => (ms === QUIET ? ((probe = run), 0) : real(run, ms))) as unknown as typeof setTimeout;
  try {
    await forAll(150, async (rng, log) => {
      const fake = new FakeCore();
      fake.holdList = true;
      const truth = new Map<string, Session>(["a", "b"].map((id) => [id, session(id, "t", 1)]));
      const core = new Core(fake.dial, async () => {}, QUIET);
      void core.run();
      await until(() => fake.listed.length === 1);
      const link = fake.listed[0].link;
      const lists: { id: number; at: number; sessions: Session[] }[] = [];
      let clock = 0;
      const snapshot = () => lists.push({ id: fake.listed[lists.length].id, at: clock, sessions: [...truth.values()] });
      const gone = new Set<string>();
      const born = new Map<string, number>();
      const landed: number[] = [];
      let shown = new Map<string, number>();
      let made = 0;
      const change = (id: string): Session => {
        const next = session(id, `t${rng.int(0, 9)}`, truth.get(id)!.rev + 1);
        truth.set(id, next);
        return next;
      };
      const look = async () => {
        await settle();
        const now = new Map(core.sessions().map((s) => [s.id, s.rev]));
        if (!landed.length) return;
        for (const [id, rev] of shown) if (!gone.has(id)) expect(now.get(id) ?? 0).toBeGreaterThanOrEqual(rev);
        for (const id of gone) expect(now.has(id)).toBe(false);
        shown = now;
      };
      const land = async (list: (typeof lists)[number]) => {
        link.push({ type: "reply", id: list.id, reply: { method: "sessions.list", result: { sessions: list.sessions, more: false } } });
        const older = landed.some((at) => at > list.at);
        const between = older && [...born].some(([id, at]) => at > list.at && truth.has(id));
        const dead = list.sessions.some((s) => gone.has(s.id));
        landed.push(list.at);
        log.push(`list of ${list.at}`);
        await look();
        met.saw("a list older than the other landed last", older);
        met.saw("a session made between the lists kept", between && [...born].some(([id, at]) => at > list.at && shown.has(id)));
        met.saw("a deleted one named by a later answer", dead && list.sessions.some((s) => gone.has(s.id) && !shown.has(s.id)));
      };
      const step = async () => {
        clock++;
        const ids = [...truth.keys()];
        const op = rng.pick(["make", "change", "delete", "update"]);
        if (op === "make") {
          const s = session(`n${made++}`, "new", 1);
          truth.set(s.id, s);
          born.set(s.id, clock);
          link.push({ type: "session", id: s.id, session: s });
          log.push(`make ${s.id}`);
        } else if (op === "change" && ids.length) {
          const s = change(rng.pick(ids));
          link.push({ type: "session", id: s.id, session: s });
          log.push(`change ${s.id}`);
        } else if (op === "delete" && ids.length) {
          const id = rng.pick(ids);
          truth.delete(id);
          gone.add(id);
          link.push({ type: "session", id, session: null });
          log.push(`delete ${id}`);
        } else if (op === "update" && ids.length) {
          const id = rng.pick(ids);
          const n = fake.updates.length;
          const call = core.call("session.update", { session: id, seen: 1 });
          await until(() => fake.updates.length > n);
          const s = change(id);
          link.push({ type: "reply", id: fake.updates[n].id, reply: { method: "session.update", result: s } });
          await call;
          if (landed.length) {
            expect(core.sessions().find((x) => x.id === id)?.rev).toBe(s.rev);
            met.saw("a change shown before any push", core.sessions().some((x) => x.id === id && x.rev === s.rev));
          }
          link.push({ type: "session", id, session: s });
          log.push(`update ${id}`);
        }
        await look();
      };
      // Core reads its list when it takes each request, between any of the changes.
      for (let i = rng.int(0, 2); i > 0; i--) await step();
      snapshot();
      log.push(`first list read at ${clock}`);
      await settle();
      probe!();
      await until(() => fake.listed.length === 2);
      for (let i = rng.int(0, 3); i > 0; i--) await step();
      snapshot();
      log.push(`second list read at ${clock}`);
      const order = rng.bool() ? [1, 0] : [0, 1];
      for (const i of order) {
        for (let n = rng.int(0, 2); n > 0; n--) await step();
        await land(lists[i]);
      }
      const listed = (sessions: Iterable<Session>) => [...sessions].map((s) => `${s.id}:${s.rev}:${s.title}`).sort();
      expect(listed(core.sessions())).toEqual(listed(truth.values()));
      core.close();
    });
  } finally {
    globalThis.setTimeout = real;
  }
  met.all();
}, 120_000);
