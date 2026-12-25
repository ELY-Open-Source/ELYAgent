import { expect, open, test } from "nsh/test";

type Asked = { link: number; id: number; method: string; params?: { thread?: string; after?: number | null; before?: number | null } };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };
/** 50 messages, 19 replies' lines after each. */
const MAIN = Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, at: 0, ...(i % 20 === 0 ? { type: "user", text: `question ${i / 20 + 1}`, turn: i / 20 + 1 } : { type: "text", text: `line ${i + 1}\n\n` }) }));
const WORKER = [{ seq: 1, at: 0, type: "user", text: "worker's task" }];
const place = (n: number) => ({ position: { x: 10, y: 4 + ((n - 1) * 320) / 49 } });

/** The whole app on a session with a Worker; after `hold` the main thread's reads wait but the first `n`. */
async function whole() {
  let due: Asked[] = [];
  let passes = Infinity;
  const sessions = [{ id: "s", dir: "/w", agent: "a", title: "One", status: "waiting", goal: false, created: 1, active: 1, rev: 1, ended: 1000, workers: [{ role: { name: "dev", agent: "a" }, state: "waiting" }] }];
  const results: Record<string, () => unknown> = { "sessions.list": () => ({ sessions, more: false }), "agents.list": () => ({ agents: [AGENT], catalog: null }), "workflows.list": () => [], "automations.list": () => [], "link.get": () => ({ via: null, online: false, revoked: false, expired: false }), "session.git": () => null, "skills.list": () => ({ skills: [], more: false }), "thread.turns": () => ({ turns: MAIN.filter((e) => e.type === "user").map((e) => ({ seq: e.seq, at: 0, text: e.text })), more: false }) };
  const app = await open("./App.props.fixture.tsx", {
    width: 1500, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const read = ({ thread, after, before }: NonNullable<Asked["params"]>) => {
    const all = thread === "main" ? MAIN : thread === "dev" ? WORKER : [];
    return after != null ? all.filter((e) => e.seq > after).slice(0, 200) : all.filter((e) => before == null || e.seq < before).slice(-200);
  };
  const answer = async () => {
    for (let round = 0; round < 60; round++) {
      const now = due.filter((a) => a.method !== "thread.read" || a.params?.thread !== "main" || passes-- > 0);
      due = due.filter((a) => !now.includes(a));
      if (!now.length) return;
      for (const a of now) {
        const result = a.method === "thread.read" ? read(a.params!) : results[a.method]?.();
        await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : result !== undefined ? { type: "reply", id: a.id, reply: { method: a.method, result } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
      }
    }
  };
  const until = async (what: string, check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) {
      await app.wait(10);
      await answer();
    }
    expect([what, check()]).toEqual([what, true]);
  };
  await until("the session", () => app.shows("id:session:local:s"));
  await app.press("id:session:local:s");
  await until("the marks", () => app.shows("id:timeline") && app.shows("text:question 50"));
  return { app, answer, until, hold: (n: number) => void (passes = n) };
}
const worker = (app: Awaited<ReturnType<typeof whole>>["app"]) => app.shows("text:worker's task");

test("T230: with a Worker open a mark already read scrolls and leaves it open; one not read closes the Worker's page and goes there, and the thread is read to its end", async () => {
  const { app, until } = await whole();
  await app.press("id:worker:local:s:dev");
  await until("the Worker", () => worker(app));
  await app.press("id:timeline", place(43));
  await until("question 43", () => app.shows("id:timeline-now:42"));
  expect(worker(app)).toBe(true);
  await app.press("id:timeline", place(5));
  await until("question 5", () => app.shows("id:timeline-now:4") && app.shows("text:question 5"));
  expect(worker(app)).toBe(false);
  await app.press("id:flow-latest");
  await until("the end", () => app.shows("text:question 50") && app.shows("id:timeline-now:49"));
});

test("T230: a Worker opened while the thread is read on after a jump leaves it part way; its latest key brings the thread's end, and so does going back to the thread", async () => {
  for (const how of ["latest", "back"] as const) {
    const { app, answer, until, hold } = await whole();
    hold(1);
    await app.press("id:timeline", place(5));
    await until("question 5", () => app.shows("text:question 5") && app.shows("id:timeline-now:4"));
    await app.press("id:worker:local:s:dev");
    hold(1);
    await until("the Worker", () => worker(app));
    hold(Infinity);
    await answer();
    expect([worker(app), app.shows("text:question 50")]).toEqual([true, false]);
    if (how === "latest") await app.press("id:flow-latest");
    else {
      await app.press("id:session:local:s");
      await answer();
      await app.wait(50);
      await answer();
      expect([app.shows("text:question 5"), worker(app)]).toEqual([true, false]);
      await app.press("id:flow-latest");
    }
    await until("the end", () => app.shows("text:question 50") && app.shows("id:timeline-now:49"));
    expect(worker(app)).toBe(false);
  }
});
