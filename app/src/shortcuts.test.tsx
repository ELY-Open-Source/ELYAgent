import { expect, open, test } from "nsh/test";

type Asked = { link: number; id: number; method: string; params?: { session?: string } };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };

/** The whole app with four sessions in two folders, the latest first; `held` keeps Core's place taken and unanswered instead. */
async function whole(held = false, storage: Record<string, string> = {}) {
  let due: Asked[] = [];
  const sessions = ["one", "two", "three", "four"].map((id, i) => ({ id, dir: `/w/${i < 2 ? "near" : "far"}`, agent: "a", title: `Title ${id}`, status: "waiting", goal: false, created: 1, active: 100 - i, rev: 1 }));
  const results: Record<string, () => unknown> = { "sessions.list": () => ({ sessions, more: false }), "agents.list": () => ({ agents: [AGENT], catalog: null }), "workflows.list": () => [{ name: "flow", roles: [{ name: "r", agent: "a" }], prompt: "p", default: true, builtin: false }], "automations.list": () => [], "link.get": () => ({ via: null, online: false, revoked: false, expired: false }), "session.git": () => null, "thread.read": () => [], "skills.list": () => ({ skills: [], more: false }) };
  const app = await open("./App.props.fixture.tsx", {
    ...(held ? { clock: {} } : {}), storage, width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => (held ? "held" : "none"), "DesktopCore.realign": () => "current" },
    } as never,
  });
  const answer = async () => {
    for (let round = 0; round < 12 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method]() } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
    }
  };
  if (!held) {
    await app.waitUntil(() => due.length > 0);
    await answer();
    await app.waitFor("id:session:local:one");
  }
  const title = () => app.accessibility("id:thread-title")!.label;
  const press = async (keys: string) => (await app.keyboard.press(keys), answer());
  return { app, answer, title, press };
}

test("T225: Ctrl+digit opens the sidebar's n-th session as it stands, folded folders left out, and does nothing past the last or in Settings; Ctrl+Tab goes back by last use; the palette opens a session from Settings", async () => {
  const { app, answer, title, press } = await whole();
  await press("mod+3");
  expect(title()).toBe("Title three");
  await press("mod+1");
  expect(title()).toBe("Title one");
  await press("mod+7");
  expect(title()).toBe("Title one");
  await press("ctrl+tab");
  expect(title()).toBe("Title three");
  await press("ctrl+tab");
  expect(title()).toBe("Title two");
  await press("ctrl+shift+tab");
  expect(title()).toBe("Title three");
  await app.press("id:folder:local:/w/near:toggle");
  await press("mod+1");
  expect(title()).toBe("Title three");
  await press("mod+2");
  expect(title()).toBe("Title four");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await press("mod+1");
  expect(app.shows("id:settings-screen")).toBe(true);
  await press("mod+k");
  await app.waitFor("id:palette-field");
  await app.type("id:palette-field", "title two");
  await app.waitFor("id:palette:session:local:two");
  await press("enter");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await answer();
  expect(title()).toBe("Title two");
});

test("T225: while Core's place is held and no Core answers for 30 s the sidebar says so with a Retry key", async () => {
  const { app } = await whole(true);
  for (let i = 0; i < 29; i++) await app.clock!.fastForward(1_000);
  expect(app.shows("text:Local service not responding")).toBe(false);
  for (let i = 0; i < 4; i++) await app.clock!.fastForward(1_000);
  expect([app.shows("text:Local service not responding"), app.accessibility("id:conn-retry")!.label]).toEqual([true, "Retry"]);
  await app.press("id:conn-retry");
  expect(app.shows("text:Local service not responding")).toBe(false);
});

test("T225: a digit the user gave a command opens no session, while the others keep theirs", async () => {
  const { app, title, press } = await whole(false, { "settings.shortcuts": JSON.stringify({ "page:skills": "mod+2" }) });
  await press("mod+3");
  expect(title()).toBe("Title three");
  await press("mod+2");
  await app.waitFor("id:settings-screen");
  expect(app.shows("text:No skills")).toBe(true);
  await press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(title()).toBe("Title three");
});

test("T225: Ctrl+Tab and Ctrl+Shift+Tab go between sessions from the message field: pressed on they go further, let go the field of the session there has the focus and the next press goes back; not under a menu or a dialog, and a key of the user's own leaves the field its keys", async () => {
  const { app, answer, title, press } = await whole();
  const field = () => app.value("id:composer-input");
  await press("mod+3");
  await press("mod+2");
  await press("mod+1");
  await app.type("id:composer-input", "half a thought");
  await press("ctrl+tab");
  await press("ctrl+tab");
  expect(title()).toBe("Title three");
  await press("ctrl+shift+tab");
  expect(title()).toBe("Title two");
  // A test without a window sends no release: unheard, it counts a second after the last step.
  await app.wait(1200);
  await press("a");
  await answer();
  expect([title(), field()]).toEqual(["Title two", "a"]);
  await press("ctrl+tab");
  expect([title(), field()]).toEqual(["Title one", "half a thought"]);
  await app.wait(1200);
  await press("b");
  expect(field()).toBe("half a thoughtb");

  for (const [open, id] of [["id:composer-setup", "id:composer-setup:panel"], ["id:composer-swarm", "id:composer-swarm:menu"]]) {
    await app.press(open);
    await app.waitFor(id);
    await press("ctrl+tab");
    expect([id, title(), app.shows(id)]).toEqual([id, "Title one", true]);
    await press("escape");
    await app.waitUntil(() => app.count(id) === 0);
  }
  await app.hover("id:session:local:one");
  await app.press("id:session-delete:local:one");
  await app.waitFor("id:delete-session-dialog");
  await press("ctrl+tab");
  expect([title(), app.shows("id:delete-session-dialog")]).toEqual(["Title one", true]);

  const own = await whole(false, { "settings.shortcuts": JSON.stringify({ next_session: "mod+left" }) });
  await own.press("mod+2");
  await own.press("mod+1");
  await own.app.type("id:composer-input", "two words");
  await own.press("mod+left");
  expect(own.title()).toBe("Title one");
});

test("T224: Alt+Left and Alt+Right go through the places seen from a text field too, whose text stays, but not under a menu, the @ list or a dialog; a key of the user's own in their place leaves the field its keys", async () => {
  const { app, answer, title, press } = await whole();
  const focus = async (text: string) => (await app.type("id:composer-input", text), answer());
  await press("mod+1");
  await press("mod+2");
  await focus("half a thought");
  await press("alt+left");
  expect(title()).toBe("Title one");
  await focus("x");
  await press("alt+right");
  expect([title(), app.value("id:composer-input")]).toEqual(["Title two", "half a thought"]);

  /** The key does nothing while `id` is up. */
  const rests = async (id: string) => {
    await app.waitFor(id);
    await press("alt+left");
    expect([id, title(), app.shows(id)]).toEqual([id, "Title two", true]);
    await press("escape");
    await app.waitUntil(() => app.count(id) === 0);
  };
  await app.press("id:composer-setup");
  await rests("id:composer-setup:panel");
  await app.press("id:composer-swarm");
  await rests("id:composer-swarm:menu");
  await focus(" @a");
  await rests("id:composer-suggest:file");
  await app.hover("id:session:local:two");
  await app.press("id:session-delete:local:two");
  await rests("id:delete-session-dialog");
  await press("alt+left");
  expect(title()).toBe("Title one");

  const own = await whole(false, { "settings.shortcuts": JSON.stringify({ back: "mod+left" }) });
  await own.press("mod+1");
  await own.press("mod+2");
  await own.app.type("id:composer-input", "two words");
  await own.press("mod+left");
  expect(own.title()).toBe("Title two");
});
