import { expect, open, test } from "nsh/test";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

test("draft mode: agent/model menu expands in place with only enabled agents, updates selection, and returns focus", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-agent");
  expect(app.shows("text:Claude Code / opus")).toBe(true);
  expect(app.shows("id:composer-stop")).toBe(false);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:opus")).toBe(true);
  expect(app.shows("text:sonnet")).toBe(true);
  expect(app.shows("text:OpenCode")).toBe(true);
  expect(app.shows("text:Codex")).toBe(false);
  expect(app.accessibility("id:composer-agent")!.expanded).toBe(true);
  expect(app.spanStyle("text:sonnet").lineHeight).toBe(16);

  await app.press("id:composer-agent:item:1");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code / sonnet")).toBe(true);
  expect(app.shows("text:pick:claude/sonnet")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-agent:menu");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code / sonnet")).toBe(true);
});

test("draft mode: Escape and outside press close the open menu and restore focus to the trigger", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-agent");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-agent:menu");

  await app.press("id:fixture", { position: { x: 400, y: 120 } });
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-agent:menu");
});

test("reduced motion: menu opens, rapid double-press cancels opening, and selection stays visible", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-agent");
  app.clock!.pause();
  await app.press("id:composer-agent");
  await app.clock!.runFor(30);
  expect(app.shows("id:composer-agent:menu")).toBe(false);
  await app.press("id:composer-agent");
  await app.clock!.runFor(200);
  expect(app.shows("id:composer-agent:menu")).toBe(false);
  expect(app.viewStyle("id:composer-agent")!.opacity).toBe(1);

  await app.press("id:composer-agent");
  await app.clock!.runFor(160);
  expect(app.shows("id:composer-agent:menu")).toBe(true);
  expect(app.viewStyle("id:composer-agent:menu")!.opacity).toBe(1);
  await app.press("id:composer-agent:item:2");
  await app.clock!.runFor(160);
  expect(app.shows("id:composer-agent:menu")).toBe(false);
  expect(app.viewStyle("id:composer-agent")!.opacity).toBe(1);
  expect(app.shows("text:OpenCode")).toBe(true);
  expect(app.shows("text:pick:opencode/")).toBe(true);
});

test("checking Swarm replaces agent/model selector with workflow dropdown defaulting to the default workflow, and New resets all draft fields", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft-readonly-send" } });
  await app.waitFor("role:checkbox[Swarm]");
  expect(app.shows("id:composer-agent")).toBe(true);
  expect(app.shows("id:composer-workflow")).toBe(false);

  await app.type("id:composer-input", "first prompt");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("role:checkbox[Goal]");
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.shows("id:composer-agent")).toBe(false);
  expect(app.shows("text:ely")).toBe(true);

  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.press("id:composer-workflow:item:0");
  await app.waitUntil(() => !app.shows("id:composer-workflow:menu"));
  expect(app.shows("text:wf:fast")).toBe(true);

  await app.press("id:btn-new");
  await app.waitFor("id:composer-agent");
  expect(app.shows("text:goal:false")).toBe(true);
  expect(app.shows("text:swarm:false")).toBe(true);
  expect(app.shows("text:wf:")).toBe(true);
  expect(app.shows("text:pick:/")).toBe(true);
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.shows("text:ely")).toBe(true);
});

test("typing enables Send, preserves indentation and trailing newlines, isolates drafts, and locks draft controls while sending", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "   ");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.clear("id:composer-input");
  await app.type("id:composer-input", "Ship it");
  await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled);
  await app.press("id:btn-s2");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === true);
  await app.press("id:btn-s1");
  await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled);

  await app.press("id:btn-hold-send");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:composer-agent")!.disabled === true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("id:btn-reject-send");
  await app.waitUntil(() => app.accessibility("id:composer-agent")!.disabled === false);
  expect(app.shows("text:sent:none")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);

  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:composer-agent")!.disabled === true);
  await app.press("id:btn-resolve-send");
  await app.waitFor('text:sent:s1:"Ship it"');
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(false);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  const app2 = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app2.waitFor("id:composer-input");
  const code = "    def task():\n        pass\n";
  await app2.type("id:composer-input", code);
  await app2.press("id:composer-send");
  await app2.waitFor(`text:sent:s1:${JSON.stringify(code)}`);
  expect(app2.accessibility("id:composer-send")!.disabled).toBe(true);
});

test("long virtualized menu scrolls to selected off-viewport item on open, keeps focus, and supports arrow navigation", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "long-menu" } });
  await app.waitFor("id:composer-agent");
  expect(app.shows("text:Claude Code / m80")).toBe(true);

  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.waitFor("id:composer-agent:item:80");
  await app.keyboard.press("arrowdown");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code / m81")).toBe(true);
  expect(app.shows("text:pick:claude/m81")).toBe(true);

  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.waitFor("id:composer-agent:item:81");
  await app.keyboard.press("home");
  await app.waitFor("id:composer-agent:item:0");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code / m0")).toBe(true);
  expect(app.shows("text:pick:claude/m0")).toBe(true);
});

test("opening the menu refreshes catalogs; removing the focused model while open removes it and moves focus to an adjacent item", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-agent");
  await app.press("id:btn-drop-refresh");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:refreshes:1")).toBe(true);
  await app.waitUntil(() => !app.shows("text:opus"));
  expect(app.shows("id:composer-agent:menu")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code / sonnet")).toBe(true);
  expect(app.shows("text:pick:claude/sonnet")).toBe(true);
});

test("running session locks Swarm and agent selector, shows Stop beside Send, keeps Send enabled, and allows live Goal toggle", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:composer-stop");
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(false);
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("true");

  await app.type("id:composer-input", "queue while running");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);
  await app.press("id:composer-send");
  await app.waitFor('text:sent:s1:"queue while running"');

  await app.press("role:checkbox[Goal]");
  await app.waitFor("text:goal:false");
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");

  await app.press("id:btn-fail-goal");
  await app.press("role:checkbox[Goal]");
  await app.wait(50);
  expect(app.shows("text:goal:false")).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");

  await app.press("id:composer-stop");
  await app.waitFor("text:stops:1");
  await app.waitUntil(() => !app.shows("id:composer-stop"));
});

test("Send and Stop take the keyboard: Tab reaches them past disabled controls, and Enter and Space press them", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:composer-stop");
  expect(app.accessibility("id:composer-input")!.label).toBe("Message");

  // From the input, Tab goes to Goal, Stop, then Send; the locked agent and Swarm take no Tab stop.
  await app.type("id:composer-input", "by Enter");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor('text:sent:s1:"by Enter"');
  expect(app.value("id:composer-input")).toBe("");

  await app.type("id:composer-input", "by Space");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("space");
  await app.waitFor('text:sent:s1:"by Space"');

  await app.type("id:composer-input", "x");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("text:stops:1");
  expect(app.value("id:composer-input")).toBe("x");
});

test("Goal checkbox follows Core's latest push even when an older Goal reply resolves afterward", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "swarm-locked" } });
  await app.waitFor("role:checkbox[Goal]");
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");
  await app.press("id:btn-race-goal");
  await app.press("role:checkbox[Goal]");
  await app.wait(60);
  expect(app.shows("text:goal:false")).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");
});

test("existing Swarm session displays locked workflow and checked disabled Swarm box", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "swarm-locked" } });
  await app.waitFor("id:composer-workflow");
  expect(app.shows("text:ely")).toBe(true);
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.checked).toBe("true");
});

test("offline disables every control and closes an open menu", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-agent");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:btn-offline");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
});

test("Worker thread is read-only and renders no composer", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "worker" } });
  await app.waitFor("text:Refactor payment callback");
  expect(app.shows("id:composer")).toBe(false);
});
