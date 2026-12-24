import { expect, open, test } from "nsh/test";
import { tally } from "./tally";

const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };
const SESSION = { id: "s", dir: "/w/p", agent: "a", title: "title s", status: "waiting", goal: false, created: 1, active: 1, rev: 1 };
type Asked = { link: number; id: number; method: string };

const DRAFT = "draft:local:s";

/** The whole app with a session of a Core the test plays open, on a clock that stands still. */
async function whole() {
  let due: Asked[] = [];
  const app = await open("./App.props.fixture.tsx", {
    clock: {}, width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const results: Record<string, unknown> = { "sessions.list": { sessions: [SESSION], more: false }, "agents.list": { agents: [AGENT], catalog: null }, "workflows.list": [], "automations.list": [], "skills.list": { skills: [], more: false }, "link.get": { via: null, online: false, revoked: false, expired: false }, "session.git": null, "thread.read": [] };
  const answer = async () => {
    for (let round = 0; round < 12 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method] } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
    }
  };
  await app.waitUntil(() => due.length > 0);
  await answer();
  await app.press("id:session:local:s");
  await answer();
  await app.waitFor("id:composer-input");
  app.clock!.pause();
  return app;
}

test("I82 (B527): a draft changed less than 400 ms before the app leaves the foreground is stored as it stands at once", async () => {
  const met = tally("a first draft", "a draft typed on", "a draft cleared");
  let cases = 0;
  for (const how of ["inactive", "background"] as const) for (const change of ["first", "on", "cleared"] as const) {
    cases++;
    const what = `${how}, ${change}`;
    const app = await whole();
    if (change !== "first") {
      await app.type("id:composer-input", "one");
      await app.clock!.runFor(500);
    }
    const before = app.storage()[DRAFT];
    expect([what, before]).toEqual([what, change === "first" ? undefined : "one"]);
    if (change === "cleared") await app.clear("id:composer-input");
    else await app.type("id:composer-input", "two");
    expect([what, "still waits", app.storage()[DRAFT]]).toEqual([what, "still waits", before]);
    await app.setLifecycle(how);
    const after = app.storage()[DRAFT];
    expect([what, after]).toEqual([what, { first: "two", on: "onetwo", cleared: undefined }[change]]);
    met.saw("a first draft", before === undefined && after !== undefined);
    met.saw("a draft typed on", before !== undefined && after !== undefined && after !== before);
    met.saw("a draft cleared", before !== undefined && after === undefined);
  }
  expect(cases).toBe(6);
  met.all();
}, 60_000);
