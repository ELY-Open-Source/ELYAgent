import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { tally } from "../tally";
import { Core, type Link } from "./core";
import { FakeCore, type FakeLink, SESSION, until } from "./core.fake";

type Params = { after?: number | null; before?: number | null; unwatch?: boolean };
const KINDS = { after: ["good", "error", "gone", "no result", "apart"], before: ["good", "error", "gone", "no result", "apart"], unwatch: ["good", "error"] } as const;
const STEPS = ["leave", "main", "worker", "older"] as const;
type Step = (typeof STEPS)[number];
const MOVES: Step[][] = [[], ...STEPS.map((a) => [a]), ...STEPS.flatMap((a) => STEPS.map((b) => [a, b]))];
/** What the client says of each answer that is wrong. */
const WHY = { error: /broken/, gone: /deleted|thread_not_found/, "no result": /events are not an array/, apart: /did not continue|left a gap/ } as const;

/** Runs `work` and gives what the client wrote to the console meanwhile. */
async function heard(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const { warn, error } = console;
  console.warn = console.error = (...said: unknown[]) => void lines.push(said.join(" "));
  try {
    await work();
  } finally {
    Object.assign(console, { warn, error });
  }
  return lines;
}

const settle = () => new Promise((done) => setTimeout(done, 0));

/** Opens main (9 events, the last 2 read) and holds back the answer to one read of `kind`. */
async function held(kind: keyof typeof KINDS) {
  const fake = new FakeCore();
  fake.append(9);
  fake.append(3, "w");
  fake.pageSize = 2;
  const links: FakeLink[] = [];
  let wanted: ((p: Params) => boolean) | null = null;
  let id: number | null = null;
  const core = new Core(async (): Promise<Link> => {
    const link = (await fake.dial()) as FakeLink;
    const write = link.write.bind(link);
    links.push(link);
    link.write = async (data) => {
      const request = JSON.parse(data) as { id: number; method: string; params: Params };
      if (request.method !== "thread.read" || !wanted?.(request.params)) return write(data);
      wanted = null;
      id = request.id;
      if (request.params.before != null) fake.reads.push({ after: null, before: request.params.before });
    };
    return link;
  }, async () => {});
  void core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 9 && fake.reads.length === 2);
  if (kind === "after") {
    wanted = (p) => p.after === 9;
    links[0].watch = null;
    fake.append(3);
    links[0].push({ type: "event", session: SESSION, thread: "main", event: fake.events[11] });
  } else if (kind === "before") {
    wanted = (p) => p.before != null;
    void core.older(view);
  } else {
    wanted = (p) => p.unwatch === true;
    core.leave();
  }
  await until(() => id !== null);
  return { fake, core, view, links, id: id! };
}

test("I52 (B001, B046, B224, B225, B228, B229, B588): when a page of a thread or an unwatch is answered badly, the connection drops only if nobody left or opened a thread since; while it stays, a good older page joins its view, is asked for once, and the thread opened again reads on to its end and its start", async () => {
  let cases = 0;
  const met = tally("a failed read dropped", "a failed read kept after the thread was left", "a failed older page dropped", "a failed older page kept after the watch moved", "a failed unwatch dropped", "a failed unwatch kept", "a thread that is gone kept", "an older page landed after the watch moved", "an older page asked for twice");
  for (const kind of Object.keys(KINDS) as (keyof typeof KINDS)[]) for (const answer of KINDS[kind]) for (const moves of MOVES) {
    cases++;
    const what = `${kind} ${answer} after [${moves}]`;
    const { fake, core, view, links, id } = await held(kind);
    let on: Step | null = kind === "unwatch" ? null : "main";
    let moved = false;
    let again = false;
    for (const step of moves) {
      if (step === "older") {
        again ||= on === "main";
        void core.older(view);
      } else if (step === "leave") {
        moved ||= on !== null;
        on = null;
        core.leave();
      } else {
        moved = true;
        on = step;
        core.watch(SESSION, step === "main" ? "main" : "w");
      }
    }
    const page = kind === "after" ? fake.events.slice(9, 11) : kind === "before" ? fake.events.slice(5, 7) : [];
    const apart = kind === "after" ? fake.events.slice(10, 12) : fake.events.slice(4, 6);
    const said = await heard(async () => {
      links[0].push(
        answer === "error" || answer === "gone"
          ? { type: "fail", id, error: { kind: answer === "gone" ? "thread_not_found" : "store", message: answer === "gone" ? "deleted" : "broken" } }
          : { type: "reply", id, reply: answer === "no result" ? { method: "thread.read" } : { method: "thread.read", result: answer === "apart" ? apart : page } },
      );
      for (let i = 0; i < 4; i++) await settle();
    });
    const failures = said.filter((l) => /thread\.read|reading/.test(l));
    // A next page that comes after its thread was left is let go unread.
    const silent = answer === "good" || (kind === "after" && answer === "apart" && moved);
    expect([what, failures.length, silent || WHY[answer].test(failures.join())]).toEqual([what, silent ? 0 : 1, true]);
    const dropped = links[0].closed;
    expect([what, dropped]).toEqual([what, !moved && answer !== "good" && answer !== "gone"]);
    const older = fake.reads.filter((r) => r.before === 8).length;
    if (kind === "before" && !dropped) {
      expect([what, older]).toEqual([what, 1]);
      expect([what, view.first()]).toEqual([what, answer === "good" ? 6 : 8]);
    }
    const [failed, stale] = [dropped, !dropped && answer !== "good" && answer !== "gone"];
    met.saw("a failed read dropped", kind === "after" && failed);
    met.saw("a failed read kept after the thread was left", kind === "after" && stale);
    met.saw("a failed older page dropped", kind === "before" && failed);
    met.saw("a failed older page kept after the watch moved", kind === "before" && stale);
    met.saw("a failed unwatch dropped", kind === "unwatch" && failed);
    met.saw("a failed unwatch kept", kind === "unwatch" && stale);
    met.saw("a thread that is gone kept", answer === "gone" && !dropped);
    met.saw("an older page landed after the watch moved", moved && view.first() === 6 && older === 1 && kind === "before");
    met.saw("an older page asked for twice", kind === "before" && again && older === 1);
    // Whatever happened, the thread opened again reads to its end and its start.
    const opened = core.watch(SESSION, "main");
    await until(() => core.state() === "open" && opened.last() === fake.events.length);
    for (let i = 0; i < 8 && !opened.complete(); i++) await core.older(opened);
    expect([what, opened.events().map((e) => e.seq)]).toEqual([what, fake.events.map((e) => e.seq)]);
    expect([what, opened.complete()]).toEqual([what, true]);
    core.close();
  }
  // 12 answers, each after none, one or two of the 4 steps.
  expect(cases).toBe(12 * (1 + 4 + 16));
  met.all();
}, 120_000);

test("I52 (B224): an older page asked for as the one before it lands is read, each page once, to the start of the thread", async () => {
  let cases = 0;
  const met = tally("a page asked for as the one before landed");
  for (let length = 1; length <= 12; length++) for (let size = 1; size <= 4; size++) {
    cases++;
    const fake = new FakeCore();
    fake.append(length);
    fake.pageSize = size;
    const core = new Core(fake.dial, async () => {});
    void core.run();
    await until(() => core.state() === "open");
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === length && fake.reads.length === 2);
    effect(() => {
      if (view.events().length > size && !view.complete()) void core.older(view);
    });
    await core.older(view);
    await until(() => view.complete());
    const asked = fake.reads.flatMap((r) => (r.before === null ? [] : [r.before]));
    const starts = Array.from({ length: Math.ceil(length / size) - 1 }, (_, i) => length - size * (i + 1) + 1);
    expect([length, size, asked]).toEqual([length, size, starts]);
    expect(view.events().map((e) => e.seq)).toEqual(fake.events.map((e) => e.seq));
    met.saw("a page asked for as the one before landed", asked.length > 1);
    core.close();
  }
  expect(cases).toBe(48);
  met.all();
});
