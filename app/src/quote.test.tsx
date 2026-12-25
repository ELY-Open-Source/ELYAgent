import { expect, open, test } from "nsh/test";

type Asked = { link: number; id: number; method: string; params?: { session?: string; after?: number | null } };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false };

/** The whole app over a Core that holds sessions `s` and `t`, each with its answer; `more` adds to both sessions and `events` to their threads. */
async function start(more: object = {}, events: object[] = []) {
  let due: Asked[] = [];
  const session = (id: string) => ({ id, dir: "/w/p", agent: "a", title: `title ${id}`, status: "waiting", goal: false, created: 1, active: 1, rev: 1, ...more });
  const results: Record<string, (a: Asked) => unknown> = {
    "sessions.list": () => ({ sessions: [session("s"), session("t")], more: false }), "agents.list": () => ({ agents: [AGENT], catalog: null }), "workflows.list": () => [], "automations.list": () => [], "skills.list": () => ({ skills: [], more: false }),
    "session.update": (a) => session(a.params!.session!), "thread.turns": () => ({ turns: [], more: false }),
    "thread.read": (a) => (a.params!.after ? [] : [{ seq: 1, at: 0, type: "text", text: `answer of ${a.params!.session}` }, ...events]),
  };
  const app = await open("./App.props.fixture.tsx", {
    width: 1200, height: 800, platform: "windows", reducedMotion: true, storage: { "draft:local:s": "stored of s", "draft:local:t": "stored of t" },
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) {
      for (const a of due.splice(0)) await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method](a) } } : { type: "fail", id: a.id, error: { kind: "io", message: "no" } }] });
      await app.wait(20);
    }
    expect(done()).toBe(true);
  };
  const go = async (id: string) => {
    await until(() => app.shows(`id:session:local:${id}`));
    await app.press(`id:session:local:${id}`);
    await until(() => app.shows(`text:answer of ${id}`) && app.value("id:composer-input") !== "");
  };
  return { app, until, go };
}

test("T226: words selected in an answer are quoted with a press under the draft stored for that session, which keeps them; another session's draft stays its own", async () => {
  const { app, until, go } = await start();
  await go("s");
  expect(app.value("id:composer-input")).toBe("stored of s");
  const answer = "id:text:text:1";
  // From the middle of the view, past the words, back to its start.
  await app.drag(answer, { x: -app.layout(answer)!.width / 2 + 1 });
  await app.waitFor("id:quote:text:1");
  await app.press("id:quote:text:1");
  const want = "stored of s\n\n> answer of s\n\n";
  await until(() => app.value("id:composer-input") === want);
  await go("t");
  expect(app.value("id:composer-input")).toBe("stored of t");
  await go("s");
  await app.waitUntil(() => app.storage()["draft:local:s"] === want);
  expect([app.value("id:composer-input"), app.storage()["draft:local:t"]]).toEqual([want, "stored of t"]);
});

test("a session that waits out a usage limit says so in its thread, and one that waits to retry does not", async () => {
  const wait = { status: "running", retry_at: Date.now() + 90 * 60_000 };
  const events = [{ seq: 2, at: 0, type: "error", message: "usage limit", kind: "agent" }, { seq: 3, at: 0, type: "status", status: "running", turn: 2 }];
  for (const [limit, line] of [[true, /^Limit reached, resuming in 1h (29|30)m$/], [undefined, /^Waiting to retry at \d\d:\d\d$/]] as const) {
    const { app, until, go } = await start({ ...wait, limit_wait: limit }, events);
    await go("s");
    await until(() => app.shows("id:retry-wait"));
    expect(app.texts().filter((x) => /Limit reached|Waiting to retry/.test(x)).map((x) => line.test(x))).toEqual([true]);
  }
});
