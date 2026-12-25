import { expect, test } from "nsh/test";
import { Core, VERSION } from "./core";
import { FakeCore, type FakeLink, SESSION, session, until } from "./core.fake";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";

test("a session pushed while sessions.list is answered is not undone by the reply", async () => {
  const fake = new FakeCore();
  fake.holdList = true;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => fake.listed.length === 1);
  const { link, id } = fake.listed[0];
  link.push({ type: "session", id: "gone", session: null });
  link.push({ type: "session", id: "new", session: session("new", "fresh", 2) });
  link.push({ type: "reply", id, reply: { method: "sessions.list", result: { sessions: [session("gone", "old", 1), session("kept", "kept", 1), session("new", "stale", 1)], more: false } } });
  await until(() => core.sessions().length === 2);
  core.close();
  expect(core.sessions().map((s) => `${s.id}:${s.title}`)).toEqual(["new:fresh", "kept:kept"]);
});

test("closing while a dial is pending closes the link it returns", async () => {
  const fake = new FakeCore();
  let finish: (() => void) | null = null;
  const core = new Core(async () => {
    await new Promise<void>((done) => (finish = done));
    return fake.dial();
  }, async () => {});
  const running = core.run();
  await until(() => finish !== null);
  core.close();
  finish!();
  await running;
  expect([...fake.links][0].closed).toBe(true);
  expect(core.state()).toBe("connecting");
});

test("a dial Core refuses, such as a stale token, is not shown as Core not running", async () => {
  const states: string[] = [];
  let dials = 0;
  const core = new Core(async () => {
    dials += 1;
    throw Object.assign(new Error(dials === 1 ? "connection refused" : "handshake rejected: 401"), { code: dials === 1 ? "ECONNREFUSED" : "EPROTO" });
  }, async () => {
    states.push(core.state());
    if (dials === 3) core.close();
  });
  await core.run();
  expect(states).toEqual(["unreachable", "reconnecting", "reconnecting"]);
});

test("after a reconnect the session list counts as listed only once the new Core answers sessions.list", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  fake.holdList = true;
  fake.cut(0);
  await until(() => fake.listed.length === 1);
  expect(core.state()).toBe("open");
  expect(core.listed()).toBe(false);
  const { link, id } = fake.listed[0];
  link.push({ type: "reply", id, reply: { method: "sessions.list", result: { sessions: [], more: false } } });
  await until(() => core.listed());
  core.close();
});

test("create does not re-insert a session deleted by push before the session.create reply arrives", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());

  // Case 1: create push then delete push arrive before the session.create reply.
  const first = core.create({ dir: "/w", agent: "stub", model: null, text: "hi", goal: false });
  await until(() => fake.created.length === 1);
  const c1 = fake.created[0];
  const s1 = session("s-del", "hi");
  c1.link.push({ type: "session", id: s1.id, session: s1 });
  await until(() => core.sessions().some((s) => s.id === s1.id));
  c1.link.push({ type: "session", id: s1.id, session: null });
  await until(() => !core.sessions().some((s) => s.id === s1.id));
  c1.link.push({ type: "reply", id: c1.id, reply: { method: "session.create", result: s1 } });
  const r1 = await first;
  expect(r1.live).toBe(false);
  expect(core.sessions().some((s) => s.id === s1.id)).toBe(false);

  // Case 2: reply arrives before any push -> inserted immediately and marked live.
  const second = core.create({ dir: "/w", agent: "stub", model: null, text: "go", goal: false });
  await until(() => fake.created.length === 2);
  const c2 = fake.created[1];
  const s2 = session("s-live", "go");
  c2.link.push({ type: "reply", id: c2.id, reply: { method: "session.create", result: s2 } });
  const r2 = await second;
  expect(r2.live).toBe(true);
  expect(core.sessions().map((s) => s.id)).toEqual(["s-live"]);
  core.close();
});

test("coalesced events frames append contiguously and fill on sequence gaps", async () => {
  const fake = new FakeCore();
  fake.append(2);
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());

  const view = core.watch(SESSION, "main");
  await until(() => view.events().length === 2);

  // Contiguous coalesced batch appends without re-reading.
  const link = [...fake.links][0];
  const readsBefore = fake.reads.length;
  const ev3: ThreadEvent = { seq: 3, at: 10, type: "text", text: "e3" };
  const ev4: ThreadEvent = { seq: 4, at: 11, type: "text", text: "e4" };
  fake.events.push(ev3, ev4);
  link.push({ type: "events", session: SESSION, thread: "main", events: [ev3, ev4] });
  await until(() => view.events().length === 4);
  expect(view.events().map((e: ThreadEvent) => e.seq)).toEqual([1, 2, 3, 4]);
  expect(fake.reads.length).toBe(readsBefore);

  // Batch with a missing seq triggers fill() and restores full continuity.
  const ev5: ThreadEvent = { seq: 5, at: 12, type: "text", text: "e5" };
  const ev6: ThreadEvent = { seq: 6, at: 13, type: "text", text: "e6" };
  fake.events.push(ev5, ev6);
  link.push({ type: "events", session: SESSION, thread: "main", events: [ev6] });
  await until(() => view.events().length === 6);
  expect(view.events().map((e: ThreadEvent) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(fake.reads.length).toBeGreaterThan(readsBefore);
  core.close();
});

test("leave drops the connection when unwatch fails while still left, and keeps it when another thread was watched", async () => {
  const fake = new FakeCore();
  fake.append(2, "a");
  fake.append(2, "b");
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.state() === "open");
  const a = core.watch(SESSION, "a");
  await until(() => a.last() === 2);

  // Case 1: unwatch write fails while still left -> drops connection so Core stops pushing, and reconnects unwatched.
  const first = [...fake.links][0];
  const origWrite1 = first.write.bind(first);
  first.write = async (data: string) => {
    const req = JSON.parse(data) as { params?: { unwatch?: boolean } };
    if (req.params?.unwatch) throw new Error("ERR_NSH_QUOTA_EXCEEDED");
    return origWrite1(data);
  };
  core.leave();
  await until(() => first.closed && fake.links.size === 2 && core.state() === "open");
  const second = [...fake.links][1];
  expect(second.watch).toBe(null);

  // Case 2: unwatch reply fails AFTER watch("b") already took over -> keeps connection open.
  core.watch(SESSION, "a");
  await until(() => second.watch === "a");
  let heldUnwatchId: number | null = null;
  const origWrite2 = second.write.bind(second);
  second.write = async (data: string) => {
    const req = JSON.parse(data) as { id: number; params?: { unwatch?: boolean } };
    if (req.params?.unwatch) {
      heldUnwatchId = req.id;
      return;
    }
    return origWrite2(data);
  };
  core.leave();
  await until(() => heldUnwatchId !== null);
  const b = core.watch(SESSION, "b");
  await until(() => b.last() === 2);
  second.push({ type: "fail", id: heldUnwatchId!, error: { kind: "store", message: "late unwatch fail" } });
  await core.call("sessions.list", {});
  expect(second.closed).toBe(false);
  expect(second.watch).toBe("b");
  core.close();
});

test("T134 T86② (V71): a session.update reply is applied, so the seen it carries ends the marking without waiting for a push", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link = [...fake.links][0];
  link.push({ type: "session", id: SESSION, session: { ...session(SESSION, "seen"), rev: 1, ended: 9, seen: 4 } });
  await until(() => core.sessions()[0]?.rev === 1);
  const marked = core.call("session.update", { session: SESSION, seen: 9 });
  await until(() => fake.updates.length === 1);
  link.push({ type: "reply", id: fake.updates[0].id, reply: { method: "session.update", result: { ...session(SESSION, "seen"), rev: 2, ended: 9, seen: 9 } } });
  await marked;
  expect(core.sessions()[0]?.seen).toBe(9);
  core.close();
});

test("session metadata monotonic rev converges across out-of-order pushes, session.config replies, stale list snapshots, and Core restarts", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link = [...fake.links][0];

  const snap = (rev: number, model: string | null, level: string | null): Session => ({
    ...session(SESSION, "rev test"),
    model,
    level,
    rev,
  });

  // Seed rev 1 (opus / null).
  link.push({ type: "session", id: SESSION, session: snap(1, "opus", null) });
  await until(() => core.sessions()[0]?.rev === 1);

  // Order 1: R1(rev 2, sonnet/null) -> R2(rev 3, sonnet/high) -> late P1(rev 2) -> P2(rev 3): must stay sonnet/high, never revert on P1.
  const c1 = core.call("session.config", { session: SESSION, model: "sonnet", level: null });
  await until(() => fake.configs.length === 1);
  link.push({ type: "reply", id: fake.configs[0].id, reply: { method: "session.config", result: snap(2, "sonnet", null) } });
  await c1;
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe(null);

  const c2 = core.call("session.config", { session: SESSION, model: "sonnet", level: "high" });
  await until(() => fake.configs.length === 2);
  link.push({ type: "reply", id: fake.configs[1].id, reply: { method: "session.config", result: snap(3, "sonnet", "high") } });
  await c2;
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe("high");

  // Late P1(rev 2) and P2(rev 3) must not revert rev 3.
  link.push({ type: "session", id: SESSION, session: snap(2, "sonnet", null) });
  link.push({ type: "session", id: SESSION, session: snap(3, "sonnet", "high") });
  await until(() => link.queue.length === 0);
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe("high");

  // Order 2: another client pushes P4(rev 4, m3/low) BEFORE our local R3(rev 3) arrives -> remote rev 4 wins, never masked.
  const c3 = core.call("session.config", { session: SESSION, model: "opus", level: "low" });
  await until(() => fake.configs.length === 3);
  link.push({ type: "session", id: SESSION, session: snap(5, "m3", "low") });
  await until(() => core.sessions()[0]?.rev === 5);
  link.push({ type: "reply", id: fake.configs[2].id, reply: { method: "session.config", result: snap(4, "opus", "low") } });
  await c3;
  expect(core.sessions()[0]?.model).toBe("m3");
  expect(core.sessions()[0]?.level).toBe("low");
  expect(core.sessions()[0]?.rev).toBe(5);

  // Order 3: stale sessions.list snapshot (rev 1) after in-flight push (rev 3) keeps rev 3; newer snapshot (rev 4) beats older in-flight push (rev 2).
  fake.holdList = true;
  fake.cut(0);
  await until(() => fake.listed.length === 1);
  // On reconnect (`hello`), rev table cleared so a restarted Core starting at rev 1 is accepted cleanly.
  const listReq = fake.listed[0];
  listReq.link.push({ type: "session", id: SESSION, session: snap(3, "sonnet", "high") });
  listReq.link.push({ type: "reply", id: listReq.id, reply: { method: "sessions.list", result: { sessions: [snap(1, "opus", null)], more: false } } });
  await until(() => core.listed());
  expect(core.sessions()[0]?.rev).toBe(3);
  expect(core.sessions()[0]?.model).toBe("sonnet");
  expect(core.sessions()[0]?.level).toBe("high");

  // Order 4: session.goal reply applies immediately via monotonic rev and is not reverted by a late lower-rev push.
  const g1 = core.call("session.goal", { session: SESSION, on: true, replace: true });
  await until(() => fake.goals.length === 1);
  const goalSnap: Session = { ...snap(6, "sonnet", "high"), goal: true, status: "waiting", tasks: null, progress: null };
  fake.goals[0].link.push({ type: "reply", id: fake.goals[0].id, reply: { method: "session.goal", result: goalSnap } });
  await g1;
  expect(core.sessions()[0]?.goal).toBe(true);
  expect(core.sessions()[0]?.status).toBe("waiting");
  expect(core.sessions()[0]?.rev).toBe(6);
  fake.goals[0].link.push({ type: "session", id: SESSION, session: { ...snap(5, "sonnet", "high"), goal: false, status: "done" } });
  await until(() => fake.goals[0].link.queue.length === 0);
  expect(core.sessions()[0]?.goal).toBe(true);
  expect(core.sessions()[0]?.status).toBe("waiting");

  // Order 4b: session.swarm reply applies immediately via monotonic rev and is not reverted by a late lower-rev push.
  const sw1 = core.call("session.swarm", { session: SESSION, workflow: "ely" });
  await until(() => fake.swarms.length === 1);
  const swarmSnap: Session = {
    ...snap(7, "sonnet", "high"),
    goal: true,
    status: "waiting",
    workflow: "ely",
    workers: [{ role: { name: "reviewer", agent: "stub", model: null, level: null } }],
  };
  fake.swarms[0].link.push({ type: "reply", id: fake.swarms[0].id, reply: { method: "session.swarm", result: swarmSnap } });
  await sw1;
  expect(core.sessions()[0]?.workflow).toBe("ely");
  expect(core.sessions()[0]?.workers?.map((w) => w.role.name)).toEqual(["reviewer"]);
  expect(core.sessions()[0]?.rev).toBe(7);
  fake.swarms[0].link.push({ type: "session", id: SESSION, session: { ...snap(6, "sonnet", "high"), workflow: null, workers: [] } });
  await until(() => fake.swarms[0].link.queue.length === 0);
  expect(core.sessions()[0]?.workflow).toBe("ely");
  expect(core.sessions()[0]?.rev).toBe(7);

  // Order 5: higher-rev sessions.list snapshot beats a lower-rev push that arrived while sessions.list was in flight.
  fake.cut(0);
  await until(() => fake.listed.length === 2);
  const listReq2 = fake.listed[1];
  listReq2.link.push({ type: "session", id: SESSION, session: snap(2, "opus", null) });
  listReq2.link.push({ type: "reply", id: listReq2.id, reply: { method: "sessions.list", result: { sessions: [snap(4, "m3", "low")], more: false } } });
  await until(() => core.listed());
  expect(core.sessions()[0]?.rev).toBe(4);
  expect(core.sessions()[0]?.model).toBe("m3");
  expect(core.sessions()[0]?.level).toBe("low");

  core.close();
});

test("reconnect without pre-list push drops old Core high rev and accepts restarted Core revisions", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link1 = [...fake.links][0];

  // Old Core reaches rev=50 with Goal on and a retry wait.
  link1.push({ type: "session", id: SESSION, session: { ...session(SESSION, "restarted", 50), goal: true, status: "running", retry_at: 5000 } });
  await until(() => core.sessions()[0]?.rev === 50);

  // Core restarts: reconnects with NO pre-list push, first sessions.list returns rev=1, Goal off.
  fake.holdList = true;
  fake.cut(0);
  await until(() => fake.listed.length === 1);
  // Display preserves pre-reconnect list until first list returns so UI does not flicker.
  expect(core.sessions()[0]?.rev).toBe(50);
  const req = fake.listed[0];
  req.link.push({ type: "reply", id: req.id, reply: { method: "sessions.list", result: { sessions: [{ ...session(SESSION, "restarted", 1), goal: false, status: "waiting" }], more: false } } });
  await until(() => core.listed());
  expect(core.sessions()[0]?.rev).toBe(1);
  expect(core.sessions()[0]?.goal).toBe(false);
  expect(core.sessions()[0]?.retry_at).toBeUndefined();

  // Subsequent session.goal reply (rev=2) on the restarted Core is accepted and not blocked by old rev=50.
  const call = core.call("session.goal", { session: SESSION, on: true });
  await until(() => fake.goals.length === 1);
  fake.goals[0].link.push({ type: "reply", id: fake.goals[0].id, reply: { method: "session.goal", result: { ...session(SESSION, "restarted", 2), goal: true, status: "waiting" } } });
  await call;
  expect(core.sessions()[0]?.rev).toBe(2);
  expect(core.sessions()[0]?.goal).toBe(true);
  core.close();
});

test("overlapping sessions.list replies never drop new sessions, keep max rev under server reorder, and honor deletes", async () => {
  const fake = new FakeCore();
  fake.holdList = true;
  const core = new Core(fake.dial, async () => {}, 30);
  core.run();
  await until(() => fake.listed.length === 2);
  const [l1, l2] = fake.listed;

  const snap = (id: string, rev: number, goal: boolean): Session => ({ ...session(id, "overlap", rev), goal });

  // Case A (no prior push): L2 returns new session s1(rev=2) first, then older L1 returns [] -> s1 stays and accepts rev=3.
  l2.link.push({ type: "reply", id: l2.id, reply: { method: "sessions.list", result: { sessions: [snap(SESSION, 2, true)], more: false } } });
  await until(() => core.sessions().some((s) => s.id === SESSION && s.rev === 2));
  l1.link.push({ type: "reply", id: l1.id, reply: { method: "sessions.list", result: { sessions: [], more: false } } });
  await until(() => core.listed());
  expect(core.sessions().map((s) => `${s.id}:${s.rev}:${s.goal}`)).toEqual([`${SESSION}:2:true`]);
  l1.link.push({ type: "session", id: SESSION, session: snap(SESSION, 3, false) });
  await until(() => core.sessions()[0]?.rev === 3);
  expect(core.sessions()[0]?.goal).toBe(false);

  // Case B (server executes L2 before L1, replies arbitrary): higher rev wins regardless of reply order.
  fake.listed.length = 0;
  fake.cut(0);
  await until(() => fake.listed.length === 2);
  const [r1, r2] = fake.listed;
  r1.link.push({ type: "reply", id: r1.id, reply: { method: "sessions.list", result: { sessions: [snap(SESSION, 4, false)], more: false } } });
  await until(() => core.listed());
  r2.link.push({ type: "reply", id: r2.id, reply: { method: "sessions.list", result: { sessions: [snap(SESSION, 3, true)], more: false } } });
  await until(() => r2.link.queue.length === 0);
  expect(core.sessions()[0]?.rev).toBe(4);
  expect(core.sessions()[0]?.goal).toBe(false);

  // Case C (delete push sandwiched between two overlapping lists): second list never resurrects deleted session.
  fake.listed.length = 0;
  fake.cut(0);
  await until(() => fake.listed.length === 2);
  const [d1, d2] = fake.listed;
  d1.link.push({ type: "reply", id: d1.id, reply: { method: "sessions.list", result: { sessions: [snap(SESSION, 1, false)], more: false } } });
  await until(() => core.listed());
  expect(core.sessions().map((s) => s.id)).toEqual([SESSION]);
  d1.link.push({ type: "session", id: SESSION, session: null });
  await until(() => core.sessions().length === 0);
  d2.link.push({ type: "reply", id: d2.id, reply: { method: "sessions.list", result: { sessions: [snap(SESSION, 1, false)], more: false } } });
  await until(() => d2.link.queue.length === 0);
  expect(core.sessions()).toEqual([]);
  core.close();
});

for (const version of [VERSION - 1, VERSION + 1]) {
  test(`a protocol ${version} hello is dropped and marks the Core foreign until a hello in this app's protocol`, async () => {
    let dials = 0;
    let droppedFirst = false;
    let foreignAtDrop = false;
    const core = new Core(async () => {
      dials += 1;
      if (dials === 1) {
        let sent = false;
        return {
          write: async () => {},
          read: () => (sent ? Promise.resolve(null) : ((sent = true), Promise.resolve(JSON.stringify({ type: "hello", version })))),
          close: () => {
            droppedFirst = true;
            foreignAtDrop = core.foreign();
          },
        };
      }
      return new FakeCore().dial();
    }, async () => {});
    core.run();
    await until(() => dials === 2 && core.listed());
    core.close();
    expect(droppedFirst).toBe(true);
    expect(foreignAtDrop).toBe(true);
    expect(core.foreign()).toBe(false);
  });
}

test("sessions.list is read page by page from the last id until Core says no more, and only then counts as listed", async () => {
  const fake = new FakeCore();
  fake.holdList = true;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => fake.listed.length === 1);
  const first = fake.listed[0];
  expect(first.params).toEqual({ lean: true });
  first.link.push({ type: "reply", id: first.id, reply: { method: "sessions.list", result: { sessions: [session("a", "a"), session("b", "b")], more: true } } });
  await until(() => fake.listed.length === 2);
  expect(core.listed()).toBe(false);
  const second = fake.listed[1];
  expect(second.params).toEqual({ after: "b", lean: true });
  second.link.push({ type: "reply", id: second.id, reply: { method: "sessions.list", result: { sessions: [session("c", "c")], more: false } } });
  await until(() => core.listed());
  expect(core.sessions().map((s) => s.id).sort()).toEqual(["a", "b", "c"]);
  core.close();
});

test("a halted push sets and clears the pause without touching the list", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link = [...fake.links][0];
  link.push({ type: "halted", halted: "disk full" });
  await until(() => core.automationsHalted() === "disk full");
  link.push({ type: "halted" });
  await until(() => core.automationsHalted() === null);
  const kept = !link.closed && core.automations().length === 0;
  core.close();
  expect(kept).toBe(true);
});

test("deploy progress and its result outlive a dropped connection", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  [...fake.links][0].push({ type: "deploy", deploy: { state: "running", started: 1, step: "login" } });
  await until(() => core.deploy()?.state === "running");
  fake.deploy = { state: "done", started: 1, url: "https://hub.example", code: "12345678", expires: 600_000 };
  fake.cut(0);
  await until(() => core.deploy()?.state === "done");
  const done = core.deploy();
  core.close();
  expect(done).toEqual({ state: "done", started: 1, url: "https://hub.example", code: "12345678", expires: 600_000 });
});

test("an automations push replaces the list and keeps the connection", async () => {
  const fake = new FakeCore();
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => core.listed());
  const link = [...fake.links][0];
  const entry = { automation: { id: "a", name: "n", prompt: "p", dir: "/d", agent: "x", goal: false, rule: { kind: "every" as const, minutes: 5 }, enabled: true, creator: { kind: "person" as const } }, next: 1 };
  link.push({ type: "automations", automations: [entry] });
  await until(() => core.automations().length === 1);
  link.push({ type: "automations", automations: [] });
  await until(() => core.automations().length === 0);
  const kept = !link.closed && fake.links.size === 1;
  core.close();
  expect(kept).toBe(true);
});

test("each connection lists automations once after sessions; a failed list is shown until the next connection answers (T129)", async () => {
  const fake = new FakeCore();
  const entry = { automation: { id: "a", name: "n", prompt: "p", dir: "/d", agent: "x", goal: false, rule: { kind: "every" as const, minutes: 5 }, enabled: true, creator: { kind: "person" as const } }, next: 1 };
  fake.automationList = null;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => fake.automationLists.length === 1);
  const first = fake.automationLists[0];
  first.link.push({ type: "fail", id: first.id, error: { kind: "io", message: "disk" } });
  await until(() => core.automationsError() === "disk");
  expect(core.automations()).toEqual([]);
  fake.automationList = [entry];
  first.link.end();
  await until(() => core.automations().length === 1);
  const second = fake.automationLists.length;
  core.close();
  expect(core.automationsError()).toBeNull();
  expect(second).toBe(2);
});

test("an automations.list reply that crossed a push does not undo it (T129)", async () => {
  const fake = new FakeCore();
  const entry = (id: string) => ({ automation: { id, name: id, prompt: "p", dir: "/d", agent: "x", goal: false, rule: { kind: "every" as const, minutes: 5 }, enabled: true, creator: { kind: "person" as const } }, next: 1 });
  fake.automationList = null;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => fake.automationLists.length === 1);
  const { link, id } = fake.automationLists[0];
  link.push({ type: "automations", automations: [entry("new")] });
  link.push({ type: "reply", id, reply: { method: "automations.list", result: [entry("old")] } });
  await until(() => core.automationsError() === null && core.automations()[0]?.automation.id === "new");
  link.push({ type: "session", id: "s", session: null });
  await new Promise((done) => setTimeout(done, 20));
  core.close();
  expect(core.automations().map((e) => e.automation.id)).toEqual(["new"]);
});

test("an automations push clears a failed list, and a list failure that crossed a push is not shown (T129)", async () => {
  const fake = new FakeCore();
  const entry = { automation: { id: "a", name: "n", prompt: "p", dir: "/d", agent: "x", goal: false, rule: { kind: "every" as const, minutes: 5 }, enabled: true, creator: { kind: "person" as const } }, next: 1 };
  fake.automationList = null;
  const core = new Core(fake.dial, async () => {});
  core.run();
  await until(() => fake.automationLists.length === 1);
  const first = fake.automationLists[0];
  first.link.push({ type: "fail", id: first.id, error: { kind: "io", message: "disk" } });
  await until(() => core.automationsError() === "disk");
  first.link.push({ type: "automations", automations: [entry] });
  await until(() => core.automationsError() === null);
  first.link.end();
  await until(() => fake.automationLists.length === 2);
  const second = fake.automationLists[1];
  second.link.push({ type: "automations", automations: [] });
  second.link.push({ type: "fail", id: second.id, error: { kind: "io", message: "late" } });
  second.link.push({ type: "session", id: "s", session: null });
  await new Promise((done) => setTimeout(done, 20));
  core.close();
  expect(core.automationsError()).toBeNull();
  expect(core.automations()).toEqual([]);
});

test("a table of slash commands is held only while a session names it: one let go of is read again, and one that comes after its last session went is not taken in", async () => {
  const fake = new FakeCore();
  const asked: { link: FakeLink; id: number }[] = [];
  const core = new Core(async () => {
    const link = (await fake.dial()) as FakeLink;
    const write = link.write.bind(link);
    link.write = async (data: string) => {
      const { id, method } = JSON.parse(data) as { id: number; method: string };
      if (method === "session.commands") asked.push({ link, id });
      else await write(data);
    };
    return link;
  }, async () => {});
  const of = (id: string, rev: number, offers?: string): Session => ({ ...session(id, id, rev), offers });
  const tell = async (id: string, s: Session | null) => {
    [...fake.links][0].push({ type: "session", id, session: s });
    await until(() => (core.sessions().find((x) => x.id === id)?.rev ?? null) === (s?.rev ?? null));
  };
  const give = async (n: number, offers: string) => {
    await until(() => asked.length === n);
    asked[n - 1].link.push({ type: "reply", id: asked[n - 1].id, reply: { method: "session.commands", result: { offers, commands: [{ name: offers, description: "" }] } } });
  };
  fake.sessions = [of("a", 1, "X"), of("b", 1, "X")];
  core.run();
  await until(() => core.listed());
  const names = (id: string) => core.commands(core.sessions().find((s) => s.id === id)!).map((c) => c.name);

  const first = core.readCommands(of("a", 1, "X"));
  await give(1, "X");
  await first;
  await tell("a", null);
  expect(names("b")).toEqual(["X"]);
  // Its last session offers another: gone with it, so it is read again when it is back.
  await tell("b", of("b", 2, "Y"));
  await tell("b", of("b", 3, "X"));
  expect(names("b")).toEqual([]);
  const late = core.readCommands(of("b", 3, "X"));
  await until(() => asked.length === 2);
  await tell("b", of("b", 4));
  await give(2, "X");
  await late;
  await tell("b", of("b", 5, "X"));
  expect(names("b")).toEqual([]);
  core.close();
});
