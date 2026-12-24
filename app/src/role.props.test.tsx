import { expect, open, test, type App } from "nsh/test";
import { tally } from "./tally";

type Asked = { link: number; machine: string; id: number; method: string; params?: Record<string, unknown> };
type Refusal = { kind: string; message: string };

const agent = (id: string, name: string, on: boolean, models: string[]) => ({ decl: { id, name, detect: id, command: [id] }, builtin: true, found: { id, path: `/${id}`, version: { Ok: "1.0.0" } }, enabled: { on, models, manual: [] }, checks: null, fit: "worker", checking: false, login: false, catalog: { models: [{ id: "m9", name: "Nine" }], current: null, levels: [] } });
const SESSION = { id: "s", dir: "/w/p", agent: "a", title: "title s", status: "waiting", goal: false, created: 1, active: 1, rev: 1 };
const FLOW = { name: "w", roles: [{ name: "dev", agent: "b", model: "m9", level: null }], prompt: "", default: true, builtin: false };

/** The whole app on a Core the test plays, which lists agent `b` as `role` says and refuses a new session and Swarm as given. */
async function whole(role: { on: boolean; models: string[] }, refusals: Record<string, Refusal>): Promise<{ app: App; answer: () => Promise<void> }> {
  const asked: Asked[] = [];
  const app = await open("./App.props.fixture.tsx", {
    width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && asked.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const results: Record<string, unknown> = {
    "sessions.list": { sessions: [SESSION], more: false },
    "agents.list": { agents: [agent("a", "Agent A", true, ["m"]), agent("b", "Agent B", role.on, role.models)], catalog: null },
    "workflows.list": [FLOW], "automations.list": [], "thread.read": [],
    "link.get": { via: null, online: false, revoked: false, expired: false },
    "session.git": { branch: "b", upstream: "origin/b", ahead: 0, changed: 0, pr: null, pr_error: null },
  };
  const reply = (a: Asked) => {
    if (a.method === "dial") return { type: "hello", version: 4 };
    if (a.method in refusals) return { type: "fail", id: a.id, error: refusals[a.method] };
    return a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method] } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } };
  };
  const answer = async () => {
    for (let i = 0; i < 12 && asked.length; i++) for (const a of asked.splice(0)) await app.host.send("frames", { link: a.link, frames: [reply(a)] });
  };
  await app.waitUntil(() => asked.length > 0);
  await answer();
  return { app, answer };
}

const MODEL: Refusal = { kind: "model_disabled", message: "role dev: model m9 of agent b is not enabled" };
const AGENT: Refusal = { kind: "agent_disabled", message: "role dev: agent b is not enabled" };
/** Every copy a refusal may show here. */
const COPY = ["Model Nine for role dev is disabled", "Agent Agent B for role dev is unavailable", "Selected model is disabled", "Selected agent is not enabled", "Failed to update Swarm"];
const MAIN: Refusal = { kind: "model_disabled", message: "model m of agent a is not enabled" };

const OTHER: Refusal = { kind: "io", message: "disk" };

test("a new session, and Swarm turned on in an open one, name the role whose model or agent Core refused, whatever the app last listed; a new session refused for its own model says that, and Swarm refused for another reason only that it failed", async () => {
  const seen = tally("new: the role's model", "new: the role's agent", "new: its own model", "open: the role's model", "open: the role's agent", "open: it failed");
  const DEV = "Model Nine for role dev is disabled";
  for (const [role, fresh, says, swarm, then] of [
    [{ on: true, models: [] }, MODEL, DEV, MODEL, DEV],
    [{ on: false, models: [] }, AGENT, "Agent Agent B for role dev is unavailable", AGENT, "Agent Agent B for role dev is unavailable"],
    [{ on: true, models: ["m9"] }, MODEL, DEV, MODEL, DEV],
    [{ on: true, models: [] }, MAIN, "Selected model is disabled", OTHER, "Failed to update Swarm"],
  ] as const) {
    const { app, answer } = await whole({ on: role.on, models: [...role.models] }, { "session.create": fresh, "session.swarm": swarm });
    const shows = async (want: string, where: "new" | "open") => {
      await answer();
      await app.waitFor("id:composer-error");
      const got = app.texts().filter((x) => COPY.includes(x)).join("; ");
      expect([where, JSON.stringify(role), got]).toEqual([where, JSON.stringify(role), want]);
      seen.saw(`${where}: ${got.startsWith("Model ") ? "the role's model" : got.startsWith("Agent ") ? "the role's agent" : where === "new" ? "its own model" : "it failed"}` as "open: it failed", got);
    };
    await app.press("id:composer-swarm");
    await app.type("id:composer-input", "go");
    await app.press("id:composer-send");
    await shows(says, "new");
    await app.press("id:session:local:s");
    await answer();
    await app.waitUntil(() => !app.shows("id:composer-error"));
    await app.press("id:composer-swarm");
    await app.waitFor("id:composer-swarm:item:0");
    await answer();
    await app.press("id:composer-swarm:item:0");
    await shows(then, "open");
    app.dispose();
  }
  seen.all();
}, 60_000);

test("on a phone 320 wide, in English and Chinese, a refusal with a role and a model name of up to 249 letters and no space wraps inside the composer", async () => {
  const app = await open("./mobile/MobileShell.fixture.tsx", { width: 320, height: 640, platform: "ios", safeArea: { top: 24, bottom: 0, left: 0, right: 0 } });
  await app.waitFor("id:session:m1:s3");
  await app.press("id:session:m1:s3");
  await app.waitFor("id:composer-input");
  await app.host.send("error", "x");
  await app.waitFor("id:composer-error");
  const line = app.layout("id:composer-error")!.height;
  for (const [role, model] of [["advisor", "Claude Fable 5"], ["a-long-role-name-of-words", "remote-magpie/claude/claude-fable-5-2[1m]"], ["r".repeat(249), "m".repeat(249)]])
    for (const text of [`Model ${model} for role ${role} is disabled`, `角色 ${role} 的模型 ${model} 已停用`]) {
      await app.host.send("error", text);
      await app.waitUntil(() => app.texts().includes(text));
      const box = app.layout("id:composer-error")!;
      const lines = Math.round(box.height / line);
      console.info(`${text.slice(0, 40)}… ${box.x},${box.width} ${lines} lines clipped ${box.clipped}`);
      expect([text.slice(0, 30), box.x >= 0 && box.x + box.width <= 320, box.clipped]).toEqual([text.slice(0, 30), true, false]);
      if (role.length + model.length > 60) expect([text.slice(0, 30), lines > 1]).toEqual([text.slice(0, 30), true]);
    }
});
