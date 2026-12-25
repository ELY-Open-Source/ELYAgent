import { expect, open, test } from "nsh/test";

type Asked = { link: number; machine: string; id: number; method: string; params?: { session?: string; thread?: string; after?: number | null; unwatch?: boolean } };
const WORK = "ely-work";

/** The whole app beside machine `ely-work` of login A, on a clock that stands still; `b` is what the machine of that name of login B does: list session `s` too, list nothing, or be offline, or with "named" the machine is the same one, whose login the directory begins to name. All that comes from A's says "A-", from B's "B-". */
async function whole(b: "same session" | "hangs" | "offline" | "named") {
  let due: Asked[] = [];
  const log: Asked[] = [];
  let login = "A";
  let named = b !== "named";
  const links = new Map<number, string>();
  /** Directory reads answered since the change. */
  let told = 0;
  const agent = (of: string) => ({ decl: { id: "a", name: `${of}-agent`, detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false });
  const session = (of: string) => ({ id: "s", dir: `/w/${of}-dir`, agent: "a", title: `${of}-title`, status: "waiting", goal: false, created: 1, active: 1, rev: 1, workers: [{ role: { name: `${of}-role`, agent: "a" } }] });
  const results: Record<string, (of: string, a: Asked) => unknown> = {
    "sessions.list": (of) => ({ sessions: of === "L" ? [] : [session(of)], more: false }),
    "agents.list": (of) => ({ agents: [agent(of)], catalog: null }),
    "workflows.list": (of) => [{ name: `${of}-flow`, roles: [], prompt: "p", default: true, builtin: false }],
    "mcp.list": (of) => ({ servers: [{ name: `${of}-mcp`, server: { command: "c" } }], revision: "r" }),
    "skills.list": (of) => ({ skills: [{ name: `${of}-skill`, description: "d", path: `/${of}`, folder: null, enabled: true }], more: false }),
    "automations.list": () => [],
    "link.get": () => ({ via: { via: "tailscale", login: `${login.toLowerCase()}@x` }, online: true, revoked: false, expired: false }),
    "session.git": () => null,
    "session.update": (of) => session(of),
    "thread.read": (of, { params }) => (params!.unwatch || params!.after ? [] : [{ seq: 1, at: 0, type: "text", text: `${of}-text of ${params!.thread}` }]),
  };
  const app = await open("./App.props.fixture.tsx", {
    clock: {}, width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: {
      "GET http://127.0.0.1:1/api/machines": () => (told += Number(login === "B" || (b === "named" && named)), { body: [{ id: "local", name: "here", online: true }, { id: WORK, name: "work", online: login === "A" || b !== "offline", ...(named ? { login: `${login.toLowerCase()}@x` } : {}) }] }),
    },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: {
        connect: (url: string, options?: { headers?: Record<string, string> }) => {
          if (url.startsWith("ask:")) (due.push(JSON.parse(url.slice(4)) as Asked), log.push(due.at(-1)!));
          // The helper turns down a machine of another login.
          else if (url.endsWith(WORK) && ![undefined, "", encodeURIComponent(`${login.toLowerCase()}@x`)].includes(options?.headers?.["X-Ely-Login"])) throw new Error("no such machine");
          return { url };
        },
      },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const answer = async () => {
    for (let round = 0; round < 14 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) {
        if (a.method === "dial") links.set(a.link, a.machine === "local" ? "L" : login);
        const of = links.get(a.link)!;
        if (of === "B" && b === "hangs" && a.method === "sessions.list") continue;
        await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method](of, a) } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
      }
    }
  };
  await app.waitUntil(() => due.length > 0);
  await answer();
  await app.waitUntil(() => due.length > 0 || app.shows(`id:session:${WORK}:s`));
  await answer();
  await app.waitFor(`id:session:${WORK}:s`);
  const of = (letter: string) => app.texts().filter((t) => t.includes(`${letter}-`));
  /** The login changes and the app reads the link and the directory again. */
  const change = async () => {
    if (b === "named") named = true;
    else {
      login = "B";
      await app.host.send("cut", WORK);
    }
    const before = log.length;
    for (let i = 0; i < 70 && !told; i++) {
      await app.clock!.runFor(1000);
      await answer();
    }
    for (let i = 0; i < 3; i++) {
      await answer();
      await app.clock!.runFor(200);
    }
    if (b === "hangs" || b === "same session") expect(log.slice(before).some((a) => a.machine === WORK && links.get(a.link) === "B")).toBe(true);
  };
  const settings = async (tab: string) => {
    await app.press("id:open-settings");
    await app.waitFor("id:settings-screen");
    await app.press(`id:settings-tab-${tab}`);
    await answer();
    await app.press("id:settings-machine-select");
    await app.waitFor("id:settings-machine-select:menu");
    await app.press("id:settings-machine-select:item:1");
    await answer();
  };
  const show: Record<string, () => Promise<void>> = {
    "the main thread": async () => {},
    "a Worker's thread": async () => (await app.press(`id:worker:${WORK}:s:A-role`), answer()),
    "the agents page": () => settings("agents"),
    "the workflows page": () => settings("workflows"),
    "the MCP page": () => settings("mcp"),
    "the skills page": () => settings("skills"),
    "a new session there": async () => {
      await app.press("id:new-session");
      await answer();
      await app.waitFor("id:new-dir");
    },
    "deleting it": async () => {
      await app.hover(`id:session:${WORK}:s`);
      await app.press(`id:session-delete:${WORK}:s`);
      await app.waitFor("id:delete-session-dialog");
    },
    "a new automation": async () => {
      await app.press("id:automations");
      await answer();
      await app.press("id:automations-new");
      await app.waitFor("id:automation-editor");
    },
  };
  return { app, answer, of, change, show, log, links };
}

test("I53: when Tailscale turns to another login whose machine has the same name, nothing of the old one stays on screen: its thread, a Worker's, a new session or automation for it, the question whether to delete a session, nor its agents, workflows, MCP servers or skills in Settings, whether the new one lists the same session, does not answer or is offline", async () => {
  for (const b of ["same session", "hangs", "offline"] as const) {
    for (const what of ["the main thread", "a Worker's thread", "the agents page", "the workflows page", "the MCP page", "the skills page", "a new session there", "deleting it", "a new automation"]) {
      const { app, answer, of, change, show, log, links } = await whole(b);
      await app.press(`id:session:${WORK}:s`);
      await answer();
      await app.waitFor("text:A-text of main");
      await show[what]();
      await app.waitUntil(() => app.shows("id:automation-editor") || of("A").length > 0);
      app.clock!.pause();
      await change();
      const at = `${b}, ${what}`;
      expect([at, of("A"), app.shows("id:automation-editor"), app.shows("id:delete-session-dialog")]).toEqual([at, [], false, false]);
      // The new session is for a machine that is still there.
      if (app.shows("id:new-machine")) expect([at, app.accessibility("id:new-machine")!.label!.includes("work")]).toEqual([at, false]);
      if (app.shows("id:settings-screen")) {
        expect([at, of("L").length > 0]).toEqual([at, true]);
        await app.keyboard.press("escape");
        await app.clock!.runFor(500);
        await answer();
      }
      const row = `id:session:${WORK}:s`;
      expect([at, app.shows(row)]).toEqual([at, b === "same session"]);
      if (b !== "same session") continue;
      // The same session id opens the new machine's thread, which follows on.
      await app.press(row);
      await answer();
      await app.clock!.runFor(500);
      expect([at, app.shows("text:B-text of main"), of("A")]).toEqual([at, true, []]);
      const link = log.findLast((a) => a.method === "thread.read" && links.get(a.link) === "B")!.link;
      await app.host.send("frames", { link, frames: [{ type: "event", session: "s", thread: "main", event: { seq: 2, at: 0, type: "user", text: "B-next" } }] });
      await app.clock!.runFor(500);
      expect([at, app.shows("text:B-next")]).toEqual([at, true]);
    }
  }
}, 180_000);

test("I53: a machine an older helper listed without a login counts as another once a newer one names it, though the login is the same: its open session closes, and opened again has what was typed for it", async () => {
  const { app, answer, change } = await whole("named");
  const row = `id:session:${WORK}:s`;
  await app.press(row);
  await answer();
  await app.waitFor("text:A-text of main");
  await app.type("id:composer-input", "half a thought");
  await app.clock!.runFor(500);
  app.clock!.pause();
  expect(app.storage()[`draft:${WORK}:s`]).toBe("half a thought");
  await change();
  expect([app.shows("text:A-text of main"), app.value("id:composer-input"), app.storage()[`draft:${WORK}:s`]]).toEqual([false, "", "half a thought"]);
  await app.press(row);
  await answer();
  await app.clock!.runFor(500);
  expect([app.shows("text:A-text of main"), app.value("id:composer-input")]).toEqual([true, "half a thought"]);
});

test("T224: Back to a page of Settings shows it for the machine it was on, though Settings closed meanwhile; once that machine is gone the page is passed over, never shown for another", async () => {
  const { app, answer, change } = await whole("offline");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.press("id:settings-tab-agents");
  await answer();
  await app.press("id:settings-machine-select");
  await app.waitFor("id:settings-machine-select:menu");
  await app.press("id:settings-machine-select:item:1");
  await answer();
  await app.waitFor("text:A-agent");
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await app.press(`id:session:${WORK}:s`);
  await answer();
  await app.keyboard.press("alt+left");
  await app.waitFor("id:settings-screen");
  await app.clock!.runFor(500);
  await answer();
  expect([app.shows("text:A-agent"), app.shows("text:L-agent")]).toEqual([true, false]);
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await app.press("id:new-session");
  await app.clock!.runFor(100);
  app.clock!.pause();
  await change();
  await app.press("id:history-back");
  await app.clock!.runFor(500);
  await answer();
  // The page seen before it, which is of no machine.
  expect([app.shows("id:settings-page-agents"), app.shows("id:settings-page-appearance")]).toEqual([false, true]);
});
