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
    if (this.mode === "throws") throw new Error("write broken");
    if (this.mode === "rejects") return Promise.reject(new Error("write broken"));
    this.asked.push(method);
    if (this.mode === "hangs") return new Promise(() => {});
    if (this.mode === "answers") this.send({ type: "reply", id, reply: { method, result: method === "sessions.list" ? { sessions: [], more: false } : [] } });
    return Promise.resolve();
  }

  close(): void {
    if (this.closes && this.reader) this.take().done(null);
  }
}

const ENDS = ["the other side ends it", "its read fails", "an unusable frame comes", "the app reconnects", "the app closes"] as const;

test("I53 exhaustive: however a link ends, whether or not closing it ends its read, and whatever became of the writes on it, every call out settles once as failed, nothing that comes with the drop is taken in, and the app dials again unless it closed", async () => {
  let cases = 0;
  const met = tally("a hung write ended", "a call without an answer ended", "a write that failed at once", "a frame that came with the drop let go", "a read left open behind", "dialled again", "closed for good");
  for (const ending of ENDS) for (const closes of [true, false]) for (const mode of ["waits", "hangs", "throws", "rejects"] as const) for (const calls of [0, 1, 2]) for (const late of [false, true]) {
    cases++;
    const what = `${ending}, closing ends the read ${closes}, writes ${mode}, calls ${calls}, a frame with it ${late}`;
    const wires: Wire[] = [];
    const core = new Core(async () => {
      wires.push(new Wire(closes));
      return wires[wires.length - 1];
    }, async () => {});
    const run = core.run();
    await until(() => core.listed() && wires[0].asked.includes("automations.list") && wires[0].reader !== null);
    const wire = wires[0];
    wire.mode = mode;
    const outcomes: string[] = [];
    for (let i = 0; i < calls; i++) void core.call("sessions.list", {}).then(() => outcomes.push("answered"), (e: Error) => outcomes.push(e.message));
    await settle();
    const early = outcomes.length;
    expect([what, early]).toEqual([what, mode === "throws" || mode === "rejects" ? calls : 0]);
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
    expect([what, outcomes]).toEqual([what, Array(calls).fill(early ? "write broken" : "core: connection closed")]);
    expect([what, core.automations()]).toEqual([what, []]);
    expect([what, wires.length]).toEqual([what, closed ? 1 : 2]);
    met.saw("a hung write ended", mode === "hangs" && outcomes.length > 0);
    met.saw("a call without an answer ended", mode === "waits" && outcomes.length > 0);
    met.saw("a write that failed at once", early > 0);
    met.saw("a frame that came with the drop let go", late && ours && core.automations().length === 0);
    met.saw("a read left open behind", wire.reader !== null);
    met.saw("dialled again", wires.length === 2);
    met.saw("closed for good", wires.length === 1);
    core.close();
  }
  expect(cases).toBe(5 * 2 * 4 * 3 * 2);
  met.all();
}, 120_000);

test("I53 property: with two session lists under way at once, answered in any order between pushes, deletions and the app's own changes, no session goes back to an older state or comes back once deleted, a change shows as soon as it is answered, and in the end exactly Core's sessions are listed", async () => {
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
