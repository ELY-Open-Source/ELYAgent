import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Core, headAfter, NO_HEAD, ThreadView } from "./core";
import { FakeCore, SESSION, session, until } from "./core.fake";

const quiet = () => new Promise((done) => setTimeout(done, 5));

test("T230 property: a jump to any event starts the view there unless it is held, and reading on, pushes, older pages and a second jump under way leave every event from its first to the thread's end once; the turn stays the latest and the link stays up", async () => {
  const count = tally("held", "read", "with an older page on the way", "with pushes", "two at once");
  await forAll(60, async (rng, log) => {
    const fake = new FakeCore();
    fake.pageSize = rng.pick([7, 50, 200]);
    fake.sessions = [session(SESSION, "t")];
    fake.append(rng.int(1, 900));
    fake.events.forEach((e, i) => i % 40 === 0 && fake.events.splice(i, 1, { seq: e.seq, at: 0, type: "user", text: "q", turn: i / 40 + 1 }));
    const core = new Core(fake.dial, async () => {});
    core.run();
    await until(() => core.state() === "open" && core.listed());
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === fake.events.length);
    await quiet();
    view.readers.add(() => false);
    const restarts = view.restarts();
    /** The latest turn once an event that numbers it was seen, never an earlier one. */
    const latest = Math.floor((fake.events.length - 1) / 40) + 1;
    const numbered = view.turn() !== null;
    expect(view.turn() ?? latest).toBe(latest);
    for (let i = rng.int(1, 4); i > 0; i--) {
      const to = rng.int(1, fake.events.length);
      const held = to >= view.first()!;
      const how = rng.pick(["plain", "older", "pushes", "twice"] as const);
      log.push(`${how} ${to} of ${fake.events.length}, held from ${view.first()}`);
      let landed!: () => void;
      const after = new Promise<void>((go) => (landed = go));
      const beside = how === "older" ? core.older(view, () => after) : how === "twice" ? core.jump(view, rng.int(1, fake.events.length)) : null;
      const done = core.jump(view, to);
      if (how === "pushes") fake.append(rng.int(1, 60));
      const ok = await done;
      if (numbered) expect(view.turn()).toBe(latest);
      landed();
      if (how === "plain") expect([ok, held || view.first() === to]).toEqual([true, true]);
      if (how === "plain") count.saw(held ? "held" : "read", ok);
      await beside;
      await until(() => view.last() === fake.events.length);
      await quiet();
      const first = view.first()!;
      expect(view.events().map((e) => e.seq)).toEqual(Array.from({ length: fake.events.length - first + 1 }, (_, n) => first + n));
      expect([view.complete(), view.turn() ?? (numbered ? null : latest), view.restarts(), core.state(), fake.links.size]).toEqual([first === 1, latest, restarts, "open", 1]);
      if (how === "older") count.saw("with an older page on the way", ok && !held);
      if (how === "pushes") count.saw("with pushes", ok && !held);
      if (how === "twice") count.saw("two at once", ok && !held);
    }
    core.close();
  });
  count.all();
});

test("T230: far back, standing at the end again starts from the newest page; a jump that fails leaves the view, and one after the thread was left does nothing", async () => {
  const fake = new FakeCore();
  fake.sessions = [{ ...session(SESSION, "t"), ended: 20_000 }];
  fake.append(20_000);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open" && core.listed());
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 20_000);
  await quiet();
  let end = false;
  view.readers.add(() => end);
  fake.faults.push((id) => ({ type: "fail", id, error: { kind: "store", message: "broken" } }));
  expect([await core.jump(view, 5), view.first(), core.state()]).toEqual([false, 19_801, "open"]);
  const before = fake.reads.length;
  expect([await core.jump(view, 5), view.first()]).toEqual([true, 5]);
  end = true;
  await until(() => view.last() === 20_000);
  expect([view.first(), view.restarts(), fake.reads.length - before < 6]).toEqual([19_801, 1, true]);
  const left = core.jump(view, 5);
  core.leave();
  expect([await left, view.first()]).toEqual([false, 19_801]);
  core.close();
});

/** A thread of 1000 events on its main thread and `w`, the main one open at its end; `last` holds back the next read and gives it when called. */
async function far() {
  const fake = new FakeCore();
  fake.sessions = [session(SESSION, "t")];
  fake.append(1_000);
  fake.append(300, "w");
  const core = new Core(fake.dial, () => new Promise((go) => setTimeout(go, 1)));
  core.run();
  await until(() => core.state() === "open" && core.listed());
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 1_000);
  await quiet();
  view.readers.add(() => false);
  const hold = () => {
    let give = () => {};
    fake.faults.push((id, p) => {
      const page = p.after == null ? fake.events.slice(-fake.pageSize) : fake.events.filter((e) => e.seq > p.after!).slice(0, fake.pageSize);
      give = () => [...fake.links][0].push({ type: "reply", id, reply: { method: "thread.read", result: page } });
      return undefined;
    });
    return () => give();
  };
  return { fake, core, view, hold };
}

test("T230: a jump whose page is on the way is off once another jump, near or far, the way back to the end or a view started again came after it, and its late page changes nothing", async () => {
  for (const later of ["near", "far", "end", "restart", "reopened"] as const) {
    const { fake, core, view, hold } = await far();
    const give = hold();
    const first = core.jump(view, 20);
    await quiet();
    if (later === "near") expect(await core.jump(view, 950)).toBe(true);
    if (later === "end") expect(await core.jump(view, null)).toBe(false);
    if (later === "restart") view.restart(fake.events.slice(-200));
    if (later === "reopened") core.watch(SESSION, "main");
    const second = later === "far" ? core.jump(view, 400) : null;
    give();
    expect([later, await first]).toEqual([later, false]);
    if (second) expect(await second).toBe(true);
    await until(() => view.last() === 1_000);
    await quiet();
    expect([later, view.first(), view.events().length, core.state()]).toEqual([later, later === "far" ? 400 : 801, later === "far" ? 601 : 200, "open"]);
    core.close();
  }
});

test("T230: a Worker opened while the thread is read on after a jump leaves it part way, known to be so; back in the thread the rest follows, from the newest page when it stands at the end, and the Worker's pushes were its own meanwhile", async () => {
  for (const end of [false, true]) {
    const { fake, core, view, hold } = await far();
    fake.sessions[0].ended = 1_000;
    fake.pageSize = 100;
    expect(view.behind).toBe(false);
    const first = hold();
    const asked = core.jump(view, 20);
    await quiet();
    const second = hold();
    first();
    expect([await asked, view.first(), view.last(), view.behind]).toEqual([true, 20, 119, true]);
    await quiet();
    const w = core.watch(SESSION, "w");
    second();
    await until(() => w.last() === 300);
    fake.append(3, "w");
    await until(() => w.last() === 303);
    expect([view.first(), view.last(), view.behind, core.state()]).toEqual([20, 119, true, "open"]);
    expect([await core.jump(view, 60), await core.jump(view, 500), view.last()]).toEqual([true, false, 119]);
    view.readers.clear();
    view.readers.add(() => end);
    core.watch(SESSION, "main");
    await until(() => view.last() === 1_000 && !view.behind);
    expect([end, view.first()]).toEqual([end, end ? 901 : 20]);
    core.close();
  }
});

test("T230: a message already read that is asked for while the newest page is on its way stays, and the thread is read on to its end; the latest asked for meanwhile still comes", async () => {
  for (const asked of [60, null]) {
    const { fake, core, view, hold } = await far();
    fake.sessions[0].ended = 1_000;
    fake.pageSize = 100;
    const first = hold();
    const jump = core.jump(view, 20);
    await quiet();
    hold();
    first();
    await jump;
    await quiet();
    core.watch(SESSION, "w");
    // What its message left below it fits the window, so the list takes itself to be at its end.
    view.readers.clear();
    view.readers.add(() => true);
    fake.cut(0);
    await until(() => core.state() === "open" && core.listed());
    await quiet();
    expect([view.first(), view.last()]).toEqual([20, 119]);
    const newest = hold();
    core.watch(SESSION, "main");
    await until(() => fake.reads.at(-1)!.after === null);
    expect(await core.jump(view, asked)).toBe(asked !== null);
    newest();
    await until(() => view.last() === 1_000);
    expect([asked, view.first(), view.behind]).toEqual([asked, asked === null ? 901 : 20, false]);
    core.close();
  }
});

test("I52 (seed 68): read back to between a turn's plans, a view tells no older plan for the one there, and tells the right one again before the last and after it", () => {
  const plan = (content: string) => ({ type: "plan", steps: [{ content, priority: "low", status: "pending" }] });
  const all = [{ type: "user", text: "q", turn: 1 }, plan("a"), { type: "text", text: "x" }, plan("b"), { type: "text", text: "x" }, plan("c"), { type: "text", text: "x" }, plan("d"), { type: "text", text: "x" }, { type: "text", text: "x" }].map((e, i) => ({ seq: i + 1, at: 0, ...e }) as ThreadEvent);
  const view = new ThreadView(SESSION, "main");
  view.page(all);
  view.trim(10);
  const told = () => view.head.plan && [view.head.plan.first, view.head.plan.last, view.head.plan.steps[0].content];
  const back = (to: number) => (view.prepend(all.slice(to - 1, view.first()! - 1)), told());
  expect([told(), back(9), back(7), back(5), back(4), back(3), back(2)]).toEqual([[2, 8, "d"], [2, 8, "d"], null, null, [2, 2, "a"], [2, 2, "a"], null]);
  view.trim(10);
  expect(told()).toEqual([2, 8, "d"]);
});

test("T230: reading on ends, whatever is read, when a thread is shorter than the view or than its session says, as after Core lost its last events", async () => {
  for (const says of [undefined, 1_000, 9_000]) for (const end of [false, true]) {
    const { fake, core, view } = await far();
    view.readers.clear();
    view.readers.add(() => end);
    fake.sessions[0].ended = says;
    fake.events.pop();
    fake.cut(0);
    await until(() => core.state() === "open" && core.listed());
    await quiet();
    const reads = fake.reads.length;
    await quiet();
    await quiet();
    expect([says, end, fake.reads.length, view.last(), core.state()]).toEqual([says, end, reads, 1_000, "open"]);
    core.watch(SESSION, "main");
    await quiet();
    expect(fake.reads.length - reads <= 2).toBe(true);
    core.close();
  }
});

test("T230 property: however a view is trimmed, read back and jumped in, it knows of those before them the turn, a call, the status and the plan, or that it does not know a plan between its turn's first and last", async () => {
  const count = tally("a message sent into a turn is read back", "a plan is known", "a call is known", "read back to the start", "a jump back into what was let go", "a jump on again after one back", "a jump past the end", "a plan between two is not told");
  await forAll(400, (rng, log) => {
    let turn = 0;
    const numbered = rng.int(0, 4) > 0;
    const says = rng.int(0, 1) === 1;
    const all = Array.from({ length: rng.int(20, 120) }, (_, i): ThreadEvent => {
      const e = { seq: i + 1, at: 0 };
      const kind = i === 0 ? "user" : rng.pick(["user", "into", "plan", "tool", "update", "ask", "text", "text", "text", "status", "retry"] as const);
      if (kind === "user") return { ...e, type: "user", text: "q", ...(numbered ? { turn: ++turn } : {}) };
      // Core before `joined` tells it by the turn alone.
      if (kind === "into") return { ...e, type: "user", text: "more", ...(numbered ? { turn } : {}), ...(says ? { joined: true } : {}) } as ThreadEvent;
      if (kind === "retry") return { ...e, type: "status", status: "running", ...(numbered ? { turn: rng.pick([turn, ++turn]) } : {}) };
      if (kind === "plan") return { ...e, type: "plan", steps: [{ content: `s${i}`, priority: "low", status: "pending" }] };
      if (kind === "tool") return { ...e, type: "tool", id: `t${i}`, title: "Read" };
      if (kind === "update") return { ...e, type: "tool", id: "t", status: "completed" };
      if (kind === "ask") return { ...e, type: "permission", id: `p${i}`, tool: { id: "t", title: "Run" }, options: [], outcome: "cancelled" };
      if (kind === "status") return { ...e, type: "status", status: rng.pick(["waiting", "stuck", "done"] as const) };
      return { ...e, type: "text", text: "x" };
    });
    const start = rng.pick([1, rng.int(1, 10)]);
    const view = new ThreadView(SESSION, "main");
    view.page(all.slice(start - 1, start - 1 + rng.pick([200, 30])));
    /** The events the view has seen without a gap, from its start on or from where a jump away from them put it. */
    let [known, seen] = [start, view.last()!];
    const right = () => {
      const first = view.first()!;
      const before = headAfter(NO_HEAD, all.slice(known - 1, first - 1));
      // Only of a plan let go between its turn's first and last is it not known what it said.
      let [after, between] = [before, false];
      for (const e of all.slice(first - 1, seen)) {
        after = headAfter(after, [e]);
        if (!after.plan) break;
        between ||= e.type === "plan" && before.plan !== null && before.plan.first < before.plan.last;
      }
      const unknown = between && view.head.plan === null;
      expect([first, view.head]).toEqual([first, unknown ? { ...before, plan: null } : before]);
      count.saw("a plan between two is not told", unknown);
    };
    for (let i = rng.int(2, 10); i > 0; i--) {
      const first = view.first()!;
      const last = view.last()!;
      const how = rng.pick(["trim", "back", "jump", "on"] as const);
      if (how === "jump") {
        const to = rng.int(1, all.length);
        if (view.holds(to)) continue;
        log.push(`jump to ${to}`);
        view.jump(all.slice(to - 1, to - 1 + rng.int(1, 20)));
        const kept = known <= to && to <= seen + 1;
        if (!kept) [known, seen] = [to, to];
        count.saw(!kept ? "a jump past the end" : to > last ? "a jump on again after one back" : "a jump back into what was let go", !kept || view.head.turn !== null);
      } else if (how === "on") {
        view.page(all.slice(last, last + rng.int(1, 30)));
      } else if (how === "trim") {
        if (first === last) continue;
        const to = rng.int(first + 1, last);
        log.push(`trim to ${to}`);
        view.trim(to);
      } else if (first > known) {
        const from = rng.int(known, first - 1);
        log.push(`read back from ${from}`);
        const page = all.slice(from - 1, first - 1);
        expect(view.prepend(page)).toBe(true);
        count.saw("a message sent into a turn is read back", numbered && page.some((e) => e.type === "user" && e.text === "more"));
        count.saw("read back to the start", view.first() === known);
      }
      seen = Math.max(seen, view.last()!);
      right();
      count.saw("a plan is known", view.head.plan);
      count.saw("a call is known", view.head.called);
    }
  });
  count.all();
});
