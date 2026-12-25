import { expect, open, test, type App } from "nsh/test";
import type { ThreadEvent } from "./protocol/ThreadEvent";

type Asked = { link: number; id: number; method: string; params?: { thread?: string; after?: number | null; before?: number | null } };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false };
const event = (seq: number) => ({ seq, at: 0, type: "user", text: `line ${seq}` }) as ThreadEvent;
const inView = (app: App, what: string) => {
  const [box, row] = [app.layout("id:flow"), app.count(what) ? app.layout(what) : null];
  return !!box && !!row && row.y >= box.y && row.y + row.height <= box.y + box.height;
};

/** A request for permission, which session `s` waits on from then until it is answered. */
const ask = (seq: number) => ({ seq, at: 0, type: "permission", id: "ask", tool: { id: "g", title: "Run the tests", kind: "execute" }, options: [{ id: "yes", name: "Allow", kind: "allow_once" }] }) as ThreadEvent;

/** The whole app with session `s` open on `thread`, whose Core the test plays; `pump` answers until nothing more is asked. */
async function whole(thread = Array.from({ length: 300 }, (_, i) => event(i + 1)), running = false, last = `text:line ${thread.length}`, coder: ThreadEvent[] | null = null) {
  let due: Asked[] = [];
  let link = 0;
  const reads: { after: number | null; before: number | null }[] = [];
  /** The threads read, in order, each with whether it was for an older page. */
  const asks: string[] = [];
  const permits = () => (thread.filter((e) => e.type === "permission").length === 1 ? ["ask"] : []);
  const permitted: unknown[] = [];
  const session = () => ({ id: "s", dir: "/w/p", agent: "a", title: "title s", status: running ? "running" : "waiting", goal: false, created: 1, active: 1, rev: thread.length, ended: running ? 0 : thread.length, seen: running ? 0 : thread.length, permits: permits(), ...(coder ? { workers: [{ role: { name: "coder", agent: "a" } }] } : {}) });
  const results: Record<string, () => unknown> = {
    "sessions.list": () => ({ sessions: [session()], more: false }), "agents.list": () => ({ agents: [AGENT], catalog: null }), "workflows.list": () => [], "automations.list": () => [], "skills.list": () => ({ skills: [], more: false }), "session.update": session,
  };
  const app = await open("./App.props.fixture.tsx", {
    width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const answer = (a: Asked) => {
    if (a.method === "dial") return { type: "hello", version: 4 };
    if (a.method === "session.permit") {
      permitted.push(a.params);
      thread.push({ seq: thread.length + 1, at: 0, type: "permission", id: "ask", outcome: { chosen: "yes" } } as ThreadEvent);
      return { type: "reply", id: a.id, reply: { method: a.method, result: session() } };
    }
    if (a.method !== "thread.read") return a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method]() } } : { type: "fail", id: a.id, error: { kind: "io", message: "no" } };
    const { after, before } = a.params!;
    const read = a.params!.thread === "coder" ? coder! : thread;
    asks.push(`${a.params!.thread}${before != null ? " older" : ""}`);
    reads.push({ after: after ?? null, before: before ?? null });
    const page = after != null ? read.slice(after, after + 200) : read.slice(0, before != null ? before - 1 : undefined).slice(-200);
    return { type: "reply", id: a.id, reply: { method: "thread.read", result: page } };
  };
  const pump = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !(done() && !due.length); i++) {
      const now = due;
      due = [];
      for (const a of now) {
        link = a.link;
        await app.host.send("frames", { link, frames: [answer(a)] });
      }
      await app.wait(20);
    }
    expect([done(), due.length]).toEqual([true, 0]);
  };
  await pump(() => app.count("id:session:local:s") > 0);
  await app.press("id:session:local:s");
  await pump(() => inView(app, last));
  await app.wait(300);
  /** Answers what is asked now, and gives the app a moment. */
  const step = async () => {
    for (const a of due.splice(0)) await app.host.send("frames", { link: (link = a.link), frames: [answer(a)] });
    await app.wait(20);
  };
  return { app, thread, reads, asks, permitted, pump, step, push: (e: ThreadEvent) => app.host.send("frames", { link, frames: [{ type: "event", session: "s", thread: "main", event: e }] }), hang: () => app.host.send("cut", "local") };
}

for (const reading of [false, true]) {
  test(`A118: after an outage 10000 events long the app ${reading ? "reads on page by page under a flow scrolled up, whose text stays in place" : "shows the newest page of a flow at its end in 2 reads, and follows what comes next"}`, async () => {
    const { app, thread, reads, pump, push, hang } = await whole();
    let mark = "text:line 300";
    if (reading) {
      await app.wheel("id:flow", { y: -900 });
      await app.wait(200);
      mark = Array.from({ length: 200 }, (_, i) => `text:line ${300 - i}`).find((m) => inView(app, m))!;
      expect(inView(app, "text:line 300")).toBe(false);
    }
    const y = app.layout(mark)!.y;
    const before = reads.length;
    for (let i = 301; i <= 10_300; i++) thread.push(event(i));
    await hang();
    const caught = () => reads.length > before && reads.at(-1)!.after === thread.length;
    await pump(caught);
    await app.wait(300);
    if (reading) {
      expect([reads.length - before, Math.abs(app.layout(mark)!.y - y) < 2]).toEqual([51, true]);
      return;
    }
    expect(reads.slice(before)).toEqual([{ after: null, before: null }, { after: 10_300, before: null }]);
    expect([inView(app, "text:line 10300"), app.count("text:line 300")]).toEqual([true, 0]);
    thread.push(event(10_301));
    await push(event(10_301));
    await app.waitUntil(() => inView(app, "text:line 10301"));
    for (let i = 0; i < 60 && reads.length === before + 2; i++) {
      await app.wheel("id:flow", { y: -2000 });
      await pump(() => true);
    }
    expect(reads.at(-1)).toEqual({ after: null, before: 10_101 });
  }, 120_000);
}

for (const [name, at, running, reopened] of [
  ["held before an outage", 290, false, false],
  ["held before an outage in a turn still running", 290, true, false],
  ["that came early in an outage", 400, false, false],
  ["3000 events above the end of a thread just opened", 300, false, true],
] as const) {
  test(`A118: a request for permission ${name} shows on the approval card and can be answered, though 3000 events follow it and the flow stays at its end`, async () => {
    const end = at + 3_000;
    const grown = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => (from + i === at ? ask(at) : event(from + i)));
    const { app, thread, reads, permitted, pump, hang } = await whole(grown(1, reopened ? end : 300), running);
    if (!reopened) {
      thread.push(...grown(301, end));
      await hang();
    }
    await pump(() => app.count("id:approval-option:yes") > 0 && inView(app, `text:line ${end}`));
    await app.wait(300);
    await pump(() => true);
    expect([reads.length < 25, app.shows("text:Run the tests")]).toEqual([true, true]);
    await app.waitUntil(() => app.enabled("id:approval-option:yes"));
    await app.press("id:approval-option:yes");
    await pump(() => permitted.length > 0 && app.count("id:approval") === 0);
    expect(permitted).toEqual([{ session: "s", id: "ask", option: "yes" }]);
    expect(inView(app, `text:line ${end}`)).toBe(true);
  }, 120_000);
}

for (const jumped of [false, true]) {
  test(`B759: a thread whose newest page holds only updates of one call begun far above ${jumped ? "is caught up after an outage" : "is opened"}: the pages above are read until a row shows, at the end, and scrolling up reads on`, async () => {
    const base = jumped ? 300 : 500;
    const thread = Array.from({ length: base }, (_, i) => event(i + 1));
    const long = [
      { type: "user", text: "build it", turn: 1 }, { type: "status", status: "running", turn: 1 },
      { type: "tool", id: "a", title: "Build", kind: "execute", status: "in_progress" },
      ...Array.from({ length: 500 }, (_, i) => ({ type: "tool", id: "a", terminal: `${i}\n` })),
      { type: "tool", id: "a", status: "completed" }, { type: "status", status: "waiting" },
    ].map((e, i) => ({ seq: base + 1 + i, at: 0, ...e }) as unknown as ThreadEvent);
    if (!jumped) thread.push(...long);
    const { app, reads, pump, push, hang } = await whole(thread, false, jumped ? undefined : "id:tool:a");
    if (jumped) {
      thread.push(...long);
      await hang();
      await pump(() => app.count("id:tool:a") > 0 && inView(app, "id:tool:a"));
      expect(reads.filter((r) => r.after === null && r.before === null).length).toBe(2);
    }
    await app.wait(300);
    await pump(() => true);
    expect([inView(app, "id:tool:a"), inView(app, "text:build it")]).toEqual([true, true]);
    const next = event(thread.length + 1);
    thread.push(next);
    await push(next);
    await app.waitUntil(() => inView(app, `text:line ${next.seq}`));
    const before = reads.length;
    for (let i = 0; i < 60 && reads.length === before; i++) {
      await app.wheel("id:flow", { y: -2000 });
      await pump(() => true);
    }
    expect([reads.length > before, reads.at(-1)!.before !== null]).toEqual([true, true]);
  }, 120_000);
}

for (const to of ["the main thread", "a new session"]) {
  test(`B759: a Worker's thread with no row to show, left for ${to} while its older pages are read, is read no further than the page on its way, and is not watched again`, async () => {
    const coder = Array.from({ length: 6_000 }, (_, i) => ({ seq: i + 1, at: 0, type: "tool", id: "a", terminal: "x\n" }) as unknown as ThreadEvent);
    const { app, asks, step } = await whole(undefined, false, undefined, coder);
    await app.press("id:worker:local:s:coder");
    const older = () => asks.filter((a) => a === "coder older").length;
    for (let i = 0; i < 200 && older() < 3; i++) await step();
    expect(older()).toBe(3);
    await app.press(to === "the main thread" ? "id:session:local:s" : "id:new-session");
    const at = asks.length;
    for (let i = 0; i < 40; i++) await step();
    const since = asks.slice(at);
    expect(since.filter((a) => a.startsWith("coder")).length).toBeLessThan(2);
    expect(since.filter((a) => a === "main").length).toBeLessThan(3);
    expect(app.count("id:tool:a")).toBe(0);
  }, 60_000);
}

test("B759: a Worker's thread with no row to show, left for the main thread while an older page is read and opened again once it landed, has the pages above read until a row shows", async () => {
  const coder = Array.from({ length: 1_200 }, (_, i) => ({ seq: i + 1, at: 0, ...(i ? { type: "tool", id: "a", terminal: "x\n" } : { type: "text", text: "looked into it" }) }) as unknown as ThreadEvent);
  const { app, asks, step } = await whole(undefined, false, undefined, coder);
  const older = () => asks.filter((a) => a === "coder older").length;
  await app.press("id:worker:local:s:coder");
  for (let i = 0; i < 200 && !asks.includes("coder"); i++) await step();
  expect(older()).toBe(0);
  await app.press("id:session:local:s");
  for (let i = 0; i < 40; i++) await step();
  expect([older(), app.count("text:looked into it")]).toEqual([1, 0]);
  await app.press("id:worker:local:s:coder");
  for (let i = 0; i < 200 && app.count("text:looked into it") === 0; i++) await step();
  expect([older(), app.count("text:looked into it")]).toEqual([5, 1]);
}, 60_000);

test("T227: with settings or the automations page over the session its request takes no key; back at the session it does", async () => {
  const thread = [event(1), event(2), ask(3)];
  const { app, permitted, pump } = await whole(thread, true, "text:line 2");
  const live = () => app.accessibility("id:approval-option:yes")?.selected === true;
  await app.waitUntil(live);
  for (const [name, over, back] of [["settings", "id:open-settings", "id:settings-close"], ["automations", "id:automations", "id:session:local:s"]]) {
    await app.press(over);
    await pump(() => true);
    await app.wait(700);
    for (const key of ["1", "enter"]) await app.keyboard.press(key);
    await pump(() => true);
    expect([name, permitted.length]).toEqual([name, 0]);
    await app.press(back);
    await pump(live);
  }
  await app.keyboard.press("1");
  await pump(() => permitted.length > 0);
  expect(permitted).toEqual([{ session: "s", id: "ask", option: "yes" }]);
}, 60_000);

test("T227: at the end of a conversation its last line stays whole in view as the input grows to its most and is emptied, and as a request comes above it", async () => {
  const { app, thread, pump, push } = await whole();
  const heights = new Set<number>();
  for (let i = 0; i < 10; i++) {
    await app.type("id:composer-input", "line\n");
    await app.wait(60);
    heights.add(app.layout("id:composer-input")!.height);
    expect([i, inView(app, "text:line 300")]).toEqual([i, true]);
  }
  expect(heights.size > 4).toBe(true);
  await app.clear("id:composer-input");
  await app.wait(300);
  expect(inView(app, "text:line 300")).toBe(true);
  thread.push(ask(301));
  await push(ask(301));
  await app.host.send("cut", "local");
  await pump(() => app.count("id:approval-option:yes") > 0);
  await app.wait(300);
  expect(inView(app, "id:flow >> text:Run the tests")).toBe(true);
}, 60_000);
