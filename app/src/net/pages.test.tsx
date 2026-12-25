import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { Core } from "./core";
import { FakeCore, SESSION, session, until } from "./core.fake";

test("pages cut short by Core's byte cap are read on until an empty page", async () => {
  const fake = new FakeCore();
  fake.append(3);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 3);
  const link = [...fake.links][0];
  link.watch = null;
  fake.append(5);
  fake.pageSize = 2;
  link.watch = "main";
  link.push({ type: "event", session: SESSION, thread: "main", event: fake.events[7] });
  await until(() => view.last() === 8);
  core.close();
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a page that does not continue the thread drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(3);
  fake.faults = [null, (id) => ({ type: "reply", id, reply: { method: "thread.read", result: fake.events.slice(0, 1) } })];
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => fake.links.size === 2 && core.state() === "open" && !fake.faults.length);
  const first = [...fake.links][0];
  await until(() => [...fake.links][1].watch === "main");
  core.close();
  expect(first.closed).toBe(true);
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3]);
});

for (const [answer, frame] of [
  ["an error", (id: number) => ({ type: "fail", id, error: { kind: "store", message: "disk busy" } })],
  ["a page that does not continue", (id: number, fake: FakeCore) => ({ type: "reply", id, reply: { method: "thread.read", result: fake.events.slice(0, 1) } })],
] as const) for (const again of [false, true]) {
  test(`${answer} for a thread read before it was left${again ? " and opened again" : ""} keeps the connection`, async () => {
    const fake = new FakeCore();
    fake.sessions = [session(SESSION, "t")];
    fake.append(3);
    const core = new Core(fake.dial, async () => {});
    core.run();
    await until(() => core.state() === "open");
    const view = core.watch(SESSION, "main");
    await until(() => view.last() === 3);
    const link = [...fake.links][0];
    let held: number | null = null;
    fake.faults = [(id) => void (held = id)];
    link.watch = null;
    fake.append(2);
    link.watch = "main";
    link.push({ type: "event", session: SESSION, thread: "main", event: fake.events[4] });
    await until(() => held !== null);
    core.leave();
    if (again) core.watch(SESSION, "main");
    link.push(frame(held!, fake));
    if (again) await until(() => view.last() === 5);
    await core.call("sessions.list", {});
    const kept = !link.closed && fake.links.size === 1;
    core.close();
    expect(kept).toBe(true);
    expect(view.last()).toBe(again ? 5 : 3);
  });
}

test("older pages are read before the first event until the thread's start, then no more", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
  expect(view.complete()).toBe(false);
  await core.older(view);
  await core.older(view);
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(view.complete()).toBe(true);
  await core.older(view);
  core.close();
  expect(fake.reads.filter((r) => r.before !== null)).toEqual([
    { after: null, before: 4 },
    { after: null, before: 2 },
  ]);
});

test("an older page that does not end right before the first event drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  fake.faults = [(id) => ({ type: "reply", id, reply: { method: "thread.read", result: fake.events.slice(0, 1) } })];
  await core.older(view);
  const closed = link.closed;
  core.close();
  expect(closed).toBe(true);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
});

test("an older page answered after the thread was left changes nothing and keeps the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  let held: number | null = null;
  fake.faults = [(id) => void (held = id)];
  const reading = core.older(view);
  await until(() => held !== null);
  core.leave();
  link.push({ type: "fail", id: held!, error: { kind: "store", message: "disk busy" } });
  await reading;
  const closed = link.closed;
  core.close();
  expect(closed).toBe(false);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
});

test("an older page answered after the watch moved to another thread still lands in its view", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.append(1, "w");
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  let held: number | null = null;
  fake.faults = [(id) => void (held = id)];
  const reading = core.older(view);
  await until(() => held !== null);
  const worker = core.watch(SESSION, "w");
  await until(() => worker.last() === 1);
  link.push({ type: "reply", id: held!, reply: { method: "thread.read", result: fake.events.slice(1, 3) } });
  await reading;
  const closed = link.closed;
  core.close();
  expect(closed).toBe(false);
  expect(view.events().map((e) => e.seq)).toEqual([2, 3, 4, 5]);
});

test("the same page asked for again after the watch left and came back is read once and keeps the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.append(1, "w");
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  let held: number | null = null;
  fake.faults = [(id) => void (held = id)];
  const reading = core.older(view);
  await until(() => held !== null);
  core.watch(SESSION, "w");
  core.watch(SESSION, "main");
  await core.older(view);
  link.push({ type: "reply", id: held!, reply: { method: "thread.read", result: fake.events.slice(1, 3) } });
  await reading;
  const closed = link.closed;
  const before = fake.reads.filter((r) => r.before !== null);
  core.close();
  expect(closed).toBe(false);
  expect(before).toEqual([{ after: null, before: 4 }]);
  expect(view.events().map((e) => e.seq)).toEqual([2, 3, 4, 5]);
});

test("an older page reply without a result drops the connection", async () => {
  const fake = new FakeCore();
  fake.append(5);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 5 && fake.reads.length === 2);
  const link = [...fake.links][0];
  fake.faults = [(id) => ({ type: "reply", id, reply: { method: "thread.read" } })];
  await core.older(view);
  const closed = link.closed;
  core.close();
  expect(closed).toBe(true);
  expect(view.events().map((e) => e.seq)).toEqual([4, 5]);
});

test("a read asked for while a page lands is not dropped", async () => {
  const fake = new FakeCore();
  fake.append(7);
  fake.pageSize = 2;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const view = core.watch(SESSION, "main");
  await until(() => view.last() === 7 && fake.reads.length === 2);
  effect(() => {
    if (view.events().length > 2 && !view.complete()) void core.older(view);
  });
  await core.older(view);
  await until(() => view.complete());
  core.close();
  expect(view.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});
