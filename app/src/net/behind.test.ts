import { expect, test } from "nsh/test";
import { tally } from "../tally";
import { Core, type ThreadView } from "./core";
import { FakeCore, SESSION, session, until } from "./core.fake";

type Inside = { threads: Map<string, ThreadView> };

async function open(fake: FakeCore): Promise<Core> {
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open" && core.listed());
  return core;
}
const seqs = (view: ThreadView) => view.events().map((e) => e.seq);
const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const quiet = () => new Promise((done) => setTimeout(done, 30));

test("I52 (B755): however many pushes come past a gap while the missed events are read, one more read waits at most, and the view has every event once", async () => {
  for (const pushed of [1, 2, 50, 300]) {
    const fake = new FakeCore();
    fake.append(5);
    const core = await open(fake);
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 5);
    await quiet();
    view.readers.add(() => false);
    const [link] = fake.links;
    link.watch = null;
    fake.append(300);
    link.watch = "main";
    const before = fake.reads.length;
    fake.append(pushed);
    await until(() => view.last() === fake.events.length);
    await quiet();
    const pages = Math.ceil((300 + pushed) / fake.pageSize);
    expect([pushed, fake.reads.length - before <= pages + 2]).toEqual([pushed, true]);
    expect(seqs(view)).toEqual(run(1, 305 + pushed));
    core.close();
  }
});

test("I52 (B756): a deleted session's views are let go, by a push or by the list after a reconnect, those of the open session only once it is left, also when the Core was closed meanwhile", async () => {
  const fake = new FakeCore();
  fake.holdList = true;
  const core = new Core(fake.dial, async () => {});
  core.run();
  const answer = async (...ids: string[]) => {
    await until(() => fake.listed.length > 0);
    const { link, id } = fake.listed.shift()!;
    link.push({ type: "reply", id, reply: { method: "sessions.list", result: { sessions: ids.map((s) => session(s, s)), more: false } } });
    await until(() => core.listed());
  };
  const held = () => [...(core as unknown as Inside).threads.keys()];
  await answer("a", "b", "c", "d");
  for (const id of ["a", "b", "c", "d"]) core.view(id, "main");
  core.view("a", "coder");
  core.watch("a", "main");
  const push = (id: string) => [...fake.links][0].push({ type: "session", id, session: null });
  push("b");
  push("a");
  await until(() => core.sessions().length === 2);
  expect(held()).toEqual(["a/main", "c/main", "d/main", "a/coder"]);
  core.watch("d", "main");
  expect(held()).toEqual(["c/main", "d/main"]);
  fake.cut(0);
  await answer("d");
  expect(held()).toEqual(["d/main"]);
  fake.cut(0);
  await answer("f");
  expect(held()).toEqual(["d/main"]);
  core.watch("f", "main");
  expect(held()).toEqual(["f/main"]);
  core.view("e", "main");
  core.close();
  expect(held()).toEqual(["f/main"]);
  core.leave();
  expect(held()).toEqual([]);
});

test("A118: a view at its end that is 10000 events behind starts again from the newest page, in 2 reads when the session tells how far it is and 5 when it does not; one scrolled up, and one at most 400 behind, read on page by page", async () => {
  const cases = [
    { name: "told", behind: 10_000, ended: true, atEnd: true, reads: 2, from: 9_806 },
    { name: "not told", behind: 10_000, ended: false, atEnd: true, reads: 5, from: 9_806 },
    { name: "scrolled up", behind: 10_000, ended: true, atEnd: false, reads: 51, from: 1 },
    { name: "400 behind", behind: 400, ended: true, atEnd: true, reads: 3, from: 1 },
    { name: "401 behind", behind: 401, ended: true, atEnd: true, reads: 2, from: 207 },
    { name: "500 behind, not told", behind: 500, ended: false, atEnd: true, reads: 5, from: 1 },
    { name: "one of two scrolled up", behind: 10_000, ended: true, atEnd: false, reads: 51, from: 1 },
  ];
  for (const how of ["reconnect", "switch"]) for (const c of cases) {
    const fake = new FakeCore();
    fake.sessions = [session(SESSION, "t")];
    fake.append(5);
    const core = await open(fake);
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 5);
    await quiet();
    view.readers.add(() => c.atEnd);
    if (c.name === "one of two scrolled up") view.readers.add(() => true);
    const again = view.restarts();
    const before = fake.reads.length;
    fake.holdList = true;
    if (how === "switch") {
      core.leave();
      await until(() => [...fake.links][0].watch === null);
    } else fake.cut(0);
    fake.append(c.behind);
    if (how === "switch") [...fake.links][0].push({ type: "session", id: SESSION, session: { ...session(SESSION, "t", 2), ...(c.ended ? { ended: 5 + c.behind } : {}) } });
    else {
      await until(() => fake.listed.length > 0);
      const { link, id } = fake.listed.shift()!;
      link.push({ type: "reply", id, reply: { method: "sessions.list", result: { sessions: [{ ...session(SESSION, "t", 2), ...(c.ended ? { ended: 5 + c.behind } : {}) }], more: false } } });
    }
    await quiet();
    if (how === "switch") core.watch(SESSION, "main");
    await until(() => view.last() === fake.events.length);
    await quiet();
    const got = { reads: fake.reads.length - before, from: view.first(), last: view.last(), restarts: view.restarts() - again, complete: view.complete() };
    expect([how, c.name, got]).toEqual([how, c.name, { reads: c.reads, from: c.from, last: 5 + c.behind, restarts: c.from > 1 ? 1 : 0, complete: c.from === 1 }]);
    expect(seqs(view)).toEqual(run(c.from, 5 + c.behind));
    fake.append(1);
    await until(() => view.last() === fake.events.length);
    core.close();
  }
}, 60_000);

test("A118: a view scrolled up while its newest page is on the way, or with an older page on the way, keeps its rows and reads on page by page", async () => {
  const seen = tally("scrolled up meanwhile", "older page on the way");
  for (const how of ["scrolled up meanwhile", "older page on the way"] as const) {
    const fake = new FakeCore();
    fake.sessions = [session(SESSION, "t")];
    fake.append(300);
    const core = await open(fake);
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 300);
    await quiet();
    let asked = 0;
    view.readers.add(() => (asked++, how === "older page on the way" || asked === 1));
    core.leave();
    await quiet();
    [...fake.links][0].push({ type: "session", id: SESSION, session: { ...session(SESSION, "t", 2), ended: 3_000 } });
    fake.append(2_700);
    await quiet();
    let land!: () => void;
    const before = fake.reads.length;
    if (how === "older page on the way") {
      core.watch(SESSION, "main");
      void core.older(view, () => new Promise<void>((done) => (land = done)));
    } else core.watch(SESSION, "main");
    await until(() => view.last() === 3_000);
    if (how === "scrolled up meanwhile") {
      seen.saw(how, asked > 1 && fake.reads[before].after === null);
      expect([view.restarts(), seqs(view)]).toEqual([0, run(101, 3_000)]);
    } else {
      seen.saw(how, land !== undefined && view.first() === 101);
      expect(view.restarts()).toBe(0);
      land();
      await until(() => view.first() === 1);
      expect([core.state(), seqs(view)]).toEqual(["open", run(1, 3_000)]);
    }
    core.close();
  }
  seen.all();
}, 60_000);

test("A118: a session said to reach further than its thread does has the newest page read once, then the thread is read on", async () => {
  for (const [length, reads, from] of [[300, 2, 101], [10_000, 2, 9_801]]) {
    const fake = new FakeCore();
    fake.append(300);
    fake.sessions = [session(SESSION, "t")];
    const core = await open(fake);
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 300);
    await quiet();
    core.leave();
    [...fake.links][0].push({ type: "session", id: SESSION, session: { ...session(SESSION, "t", 2), ended: 20_000 } });
    await quiet();
    fake.append(length - 300);
    const before = fake.reads.length;
    core.watch(SESSION, "main");
    await quiet();
    await until(() => view.last() === length);
    await quiet();
    expect([length, fake.reads.slice(before).length, view.first(), seqs(view).length]).toEqual([length, reads, from, length - from + 1]);
    core.close();
  }
});

test("A110 A118: a newest page let go because the view was scrolled up meanwhile still counts as the read under way having ended", async () => {
  const fake = new FakeCore();
  fake.append(300);
  fake.sessions = [session(SESSION, "t")];
  const core = await open(fake);
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 300);
  await quiet();
  core.leave();
  [...fake.links][0].push({ type: "session", id: SESSION, session: { ...session(SESSION, "t", 2), ended: 3_000 } });
  await quiet();
  fake.append(2_700);
  let asked = 0;
  view.readers.add(() => ++asked === 1);
  fake.faults.push(null, () => undefined);
  const before = fake.reads.length;
  core.watch(SESSION, "main");
  const got = await Promise.race([core.arrived(view), new Promise((done) => setTimeout(() => done("waits"), 500))]);
  expect([got, asked > 1, fake.reads.slice(before)]).toEqual([true, true, [{ after: null, before: null }, { after: 300, before: null }]]);
  core.close();
});

test("A118: one catching up reads the newest page once at most, while the thread keeps growing, also after a jump let go because the view was scrolled up for a moment", async () => {
  for (const how of ["keeps growing", "keeps growing after a jump", "scrolled up for a moment"] as const) {
    const fake = new FakeCore();
    fake.append(300);
    fake.sessions = [session(SESSION, "t")];
    const core = await open(fake);
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 300);
    await quiet();
    let asked = 0;
    view.readers.add(() => (asked++, how !== "scrolled up for a moment" || asked !== 2));
    core.leave();
    if (how !== "keeps growing") [...fake.links][0].push({ type: "session", id: SESSION, session: { ...session(SESSION, "t", 2), ended: 20_000 } });
    await quiet();
    fake.append(how === "keeps growing" ? 500 : 5_000);
    const before = fake.reads.length;
    // Each read finds 2 more events than the one before it, none pushed.
    const grow = () => {
      for (let i = 0; i < 2; i++) fake.events.push({ seq: fake.events.length + 1, at: 0, type: "text", text: "more" });
      return null;
    };
    fake.faults.push(...Array.from({ length: 40 }, () => grow));
    core.watch(SESSION, "main");
    await until(() => fake.faults.length === 0);
    await until(() => view.last() === fake.events.length);
    const reads = fake.reads.slice(before);
    expect([how, reads.filter((r) => r.after === null).length, view.restarts()]).toEqual([how, 1, how === "keeps growing after a jump" ? 1 : 0]);
    core.close();
  }
});

test("A118: only the main thread is read above its first event beside an open Worker; a Worker left for it is not", async () => {
  const fake = new FakeCore();
  fake.append(500);
  fake.append(500, "w");
  fake.sessions = [session(SESSION, "t")];
  const core = await open(fake);
  const main = core.watch(SESSION, "main");
  await until(() => main.last() === 500);
  const w = core.watch(SESSION, "w");
  await until(() => w.last() === 500);
  await quiet();
  await core.older(main, async () => {});
  expect(main.first()).toBe(101);
  core.watch(SESSION, "main");
  await quiet();
  const before = fake.reads.length;
  await core.older(w, async () => {});
  expect([w.first(), fake.reads.length]).toEqual([301, before]);
  core.close();
});
