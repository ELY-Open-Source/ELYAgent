import { expect, open, test } from "nsh/test";
import { openSetup } from "./openSetup";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

test("draft mode: agent/model menu expands in place with only enabled agents, updates selection, and returns focus", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-setup");
  expect(app.shows("text:Claude Code · Opus 5.5")).toBe(true);
  expect(app.shows("id:composer-stop")).toBe(false);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:Opus 5.5")).toBe(true);
  expect(app.shows("text:Sonnet 5.5")).toBe(true);
  expect(app.shows("role:menuitem[Sonnet 5.5, sonnet]")).toBe(true);
  expect(app.shows("text:OpenCode")).toBe(true);
  expect(app.shows("text:Codex")).toBe(false);
  await openSetup(app);
  expect(app.accessibility("id:composer-agent")!.expanded).toBe(true);
  expect(app.spanStyle("text:Sonnet 5.5").lineHeight).toBe(16);

  await app.press("id:composer-agent:item:1");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code · Sonnet 5.5")).toBe(true);
  expect(app.shows("text:pick:claude/sonnet")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-agent:menu");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code · Sonnet 5.5")).toBe(true);
});

test("draft mode: Escape and outside press close the open menu and restore focus to the trigger", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-setup");
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-agent:menu");

  await app.press("id:fixture", { position: { x: 400, y: 120 } });
  await app.waitUntil(() => !app.shows("id:composer-agent:menu") && !app.shows("id:composer-setup:panel"));
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-setup:panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:composer-setup:panel"));
});

test("reduced motion: menu opens, rapid double-press cancels opening, and selection stays visible", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-setup");
  app.clock!.pause();
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.clock!.runFor(30);
  expect(app.shows("id:composer-agent:menu")).toBe(false);
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.clock!.runFor(200);
  expect(app.shows("id:composer-agent:menu")).toBe(false);
  await openSetup(app);
  expect(app.viewStyle("id:composer-agent")!.opacity).toBe(1);

  await openSetup(app);
  await app.press("id:composer-agent");
  await app.clock!.runFor(160);
  expect(app.shows("id:composer-agent:menu")).toBe(true);
  expect(app.viewStyle("id:composer-agent:menu")!.opacity).toBe(1);
  await app.press("id:composer-agent:item:2");
  await app.clock!.runFor(160);
  expect(app.shows("id:composer-agent:menu")).toBe(false);
  await openSetup(app);
  expect(app.viewStyle("id:composer-agent")!.opacity).toBe(1);
  expect(app.shows("text:OpenCode")).toBe(true);
  expect(app.shows("text:pick:opencode/")).toBe(true);
});

test("checking Swarm adds a workflow dropdown defaulting to the default workflow beside the agent/model picker that picks main, and New resets all draft fields", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft-readonly-send" } });
  await app.waitFor("role:checkbox[Swarm]");
  await openSetup(app);
  expect(app.shows("id:composer-agent")).toBe(true);
  expect(app.shows("id:composer-workflow")).toBe(false);

  await app.type("id:composer-input", "first prompt");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("role:checkbox[Goal]");
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  await openSetup(app);
  expect(app.shows("id:composer-agent")).toBe(true);
  expect(app.shows("text:ely")).toBe(true);

  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.press("id:composer-workflow:item:0");
  await app.waitUntil(() => !app.shows("id:composer-workflow:menu"));
  expect(app.shows("text:wf:fast")).toBe(true);

  await app.press("id:btn-new");
  await app.waitFor("id:composer-setup");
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
  await app.waitUntil(() => app.accessibility("id:composer-setup")!.disabled === true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("id:btn-reject-send");
  await app.waitUntil(() => app.accessibility("id:composer-setup")!.disabled === false);
  expect(app.shows("text:sent:none")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);

  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:composer-setup")!.disabled === true);
  await app.press("id:btn-resolve-send");
  await app.waitFor('text:sent:s1:"Ship it"');
  expect(app.accessibility("id:composer-setup")!.disabled).toBe(false);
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
  await app.waitFor("id:composer-setup");
  expect(app.shows("text:Claude Code · m80")).toBe(true);

  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.waitFor("id:composer-agent:item:80");
  await app.keyboard.press("arrowdown");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code · m81")).toBe(true);
  expect(app.shows("text:pick:claude/m81")).toBe(true);

  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.waitFor("id:composer-agent:item:81");
  await app.keyboard.press("home");
  await app.waitFor("id:composer-agent:item:0");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code · m0")).toBe(true);
  expect(app.shows("text:pick:claude/m0")).toBe(true);
});

test("opening the menu refreshes catalogs; removing the focused model while open removes it and moves focus to an adjacent item", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-setup");
  await app.press("id:btn-drop-refresh");
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:refreshes:2")).toBe(true);
  await app.waitUntil(() => !app.shows("text:Opus 5.5"));
  expect(app.shows("id:composer-agent:menu")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:Claude Code · Sonnet 5.5")).toBe(true);
  expect(app.shows("text:pick:claude/sonnet")).toBe(true);
});

test("Send and Stop take the keyboard: Tab reaches them past disabled controls, and Enter and Space press them", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:composer-stop");
  expect(app.accessibility("id:composer-input")!.label).toBe("Message");

  // From the input, Tab goes to Model, Goal, Stop, then Send; locked Swarm takes no Tab stop.
  await app.type("id:composer-input", "by Enter");
  await app.keyboard.press("tab");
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
  await app.keyboard.press("tab");
  await app.keyboard.press("space");
  await app.waitFor('text:sent:s1:"by Space"');

  await app.type("id:composer-input", "x");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("text:stops:1");
  expect(app.value("id:composer-input")).toBe("x");
});

test("offline disables every control and closes an open menu", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-setup");
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:btn-offline");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.accessibility("id:composer-setup")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
});

test("Worker thread is read-only and renders no composer", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "worker" } });
  await app.waitFor("text:Refactor payment callback");
  expect(app.shows("id:composer")).toBe(false);
});

test("cached thinking levels show a Level picker only for matching cached models, reset on model switch, and stay in Swarm", async () => {
  const plain = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await plain.waitFor("id:composer-setup");
  await openSetup(plain);
  expect(plain.shows("id:composer-level")).toBe(false);

  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft-levels" } });
  await openSetup(app);
  await app.waitFor("id:composer-level");
  expect(app.shows("id:composer-level >> text:Default")).toBe(true);
  expect(app.shows("text:level:none")).toBe(true);

  await openSetup(app);
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  expect(app.accessibility("id:composer-level:item:0")!.label).toBe("Default");
  expect(app.accessibility("id:composer-level:item:3")!.label).toBe("High");
  await app.press("id:composer-level:item:3");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:High")).toBe(true);
  expect(app.shows("text:level:high")).toBe(true);

  // Returning to Default clears the draft level.
  await openSetup(app);
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:0");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  expect(app.shows("text:level:none")).toBe(true);

  // Pick High again, then switch to sonnet (whose levels are not cached): picker hides and level resets.
  await openSetup(app);
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:3");
  await app.waitFor("text:level:high");
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:1");
  await openSetup(app);
  await app.waitUntil(() => !app.shows("id:composer-level"));
  expect(app.shows("text:level:none")).toBe(true);

  // Switch back to opus, then toggle Swarm: the level picker stays, since the chosen model is main.
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:0");
  await openSetup(app);
  await app.waitFor("id:composer-level");
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  await openSetup(app);
  expect(app.shows("id:composer-level")).toBe(true);
});

test("Flow content column and Composer card share exact left edge and width at 320, 359, 360, and desktop", async () => {
  const cases = [
    { width: 320, height: 640, platform: "ios" as const, expectedPad: 18 },
    { width: 359, height: 640, platform: "ios" as const, expectedPad: 18 },
    { width: 360, height: 640, platform: "ios" as const, expectedPad: 24 },
    { width: 1200, height: 800, platform: "windows" as const, expectedPad: null },
  ];
  for (const c of cases) {
    const app = await open("./Composer.fixture.tsx", { width: c.width, height: c.height, platform: c.platform, storage: { scenario: "existing" } });
    await app.waitFor("id:composer-card");
    await app.waitFor("id:block:user:1");
    const card = app.layout("id:composer-card")!;
    const block = app.layout("id:block:user:1")!;
    expect(block.x).toBe(card.x);
    expect(block.width).toBe(card.width);
    if (c.expectedPad !== null) {
      expect(card.x).toBe(c.expectedPad);
      expect(card.width).toBe(c.width - c.expectedPad * 2);
    }
  }

  // Worker read-only view uses the exact same horizontal column margin at 320 pt.
  const worker = await open("./Composer.fixture.tsx", { width: 320, height: 640, platform: "ios", storage: { scenario: "worker" } });
  await worker.waitFor("id:block:user:1");
  const wBlock = worker.layout("id:block:user:1")!;
  expect(wBlock.x).toBe(18);
  expect(wBlock.width).toBe(284);
});

test("empty Agent/Workflow pickers stay disabled unless failed, then recover only their own catalog without refetching once loaded", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "empty-recovery" } });
  await app.waitFor("id:composer-setup");
  // While loading or loaded with 0 enabled agents, empty picker is disabled and cannot be pressed to fire requests.
  expect(app.accessibility("id:composer-setup")!.disabled).toBe(true);
  expect(app.enabled("id:composer-setup")).toBe(false);
  expect(app.shows("text:recover:0/0")).toBe(true);

  // Same for empty Workflow picker when not in failed state.
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.enabled("id:composer-workflow")).toBe(false);
  expect(app.shows("text:recover:0/0")).toBe(true);
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-setup");

  // Once catalog load fails (`canRecover*` becomes true), pickers enable and recover only their own catalog.
  await app.press("id:btn-fail-catalogs");
  await app.waitUntil(() => app.accessibility("id:composer-setup")!.disabled === false);
  await openSetup(app);
  expect(app.shows("text:recover:0/0")).toBe(true);
  await app.press("id:composer-agent");
  await app.waitFor("text:recover:1/0");
  await openSetup(app);
  await app.waitFor("id:composer-agent >> text:Claude Code · Opus 5.5");

  // Once loaded, opening Agent picker opens the menu without firing another recovery or workflow fetch.
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:recover:1/0")).toBe(true);
  await app.keyboard.press("escape");

  // Switching to Swarm while workflows failed lets Workflow picker recover ONLY workflows.
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(false);
  await app.press("id:composer-workflow");
  await app.waitFor("text:recover:1/1");
  await app.waitFor("id:composer-workflow >> text:ely");

  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  expect(app.shows("text:recover:1/1")).toBe(true);
});

test("ComposerKey preserves hover ink-inversion across failed send re-enable and clears when pointer leaves while disabled", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "hello");
  const idleBg = app.viewStyle("id:composer-send")!.backgroundColor;
  expect(idleBg).toBeTruthy();

  // Hover inverts primary Send background from accent to foreground.
  await app.hover("id:composer-send");
  const hoverBg = app.viewStyle("id:composer-send")!.backgroundColor;
  expect(hoverBg).not.toBe(idleBg);

  // Press Send while send fails immediately: button disables during in-flight promise, then re-enables with pointer still over it -> stays inverted.
  await app.press("id:btn-fail-send");
  await app.hover("id:composer-send");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);
  expect(app.viewStyle("id:composer-send")!.backgroundColor).toBe(hoverBg);

  // Hold send, press Send (button disables), move pointer away while disabled, then reject -> must NOT stay inverted.
  await app.press("id:btn-hold-send");
  await app.hover("id:composer-send");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === true);
  await app.hover("id:composer-input");
  await app.press("id:btn-reject-send");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);
  expect(app.viewStyle("id:composer-send")!.backgroundColor).toBe(idleBg);
});

const LONG = "remote-magpie/claude/claude-opus-5-6-with-a-million-tokens[1m]";

test("on the desktop a model name cut short shows whole while the pointer rests on it, on the button, in the panel and in the menu; a name that fits has no tooltip (T200)", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "long-names" } });
  await app.waitFor("id:composer-setup");
  const names = (text: string) => app.texts().filter((s) => s === text).length;
  const agent = `Claude Code · ${LONG}`;
  expect(names(agent)).toBe(1);
  await app.hover("id:composer-setup");
  await app.waitUntil(() => names(agent) === 2);
  await openSetup(app);
  await app.waitUntil(() => names(agent) === 2);
  await app.hover("id:composer-agent");
  await app.waitUntil(() => names(agent) === 3);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.hover("id:composer-agent:item:1");
  await app.wait(1000);
  expect([names("m2"), names(LONG)]).toEqual([1, 1]);
  await app.hover("id:composer-agent:item:0");
  await app.waitUntil(() => names(LONG) === 2);
});

test("on a phone a long model name wraps in the menu and shows whole, and the menu holds every row (T200)", async () => {
  for (const platform of ["ios", "android"] as const) {
    const app = await open("./Composer.fixture.tsx", { width: 320, height: 640, platform, storage: { scenario: "long-names" } });
    await openSetup(app);
    await app.press("id:composer-agent");
    await app.waitFor("id:composer-agent:menu");
    await app.wait(300);
    const [menu, long, short] = ["", ":item:0", ":item:1"].map((s) => app.layout(`id:composer-agent${s || ":menu"}`)!);
    expect([platform, long.height > short.height, short.clipped, short.y + short.height <= menu.y + menu.height]).toEqual([platform, true, false, true]);
    expect(app.layout(`id:composer-agent:menu >> text:${LONG}`)!.height).toBeGreaterThan(20);
  }
});

test("on a phone the panel's model button wraps, so a session's model shows whole after it was disabled and left the menu (T200)", async () => {
  for (const platform of ["ios", "android"] as const) {
    const app = await open("./Composer.fixture.tsx", { width: 320, height: 640, platform, storage: { scenario: "long-stale" } });
    await openSetup(app);
    const name = app.layout(`id:composer-agent >> text:Claude Code · ${LONG}`)!;
    const panel = app.layout("id:composer-setup:panel")!;
    expect([platform, name.height > 20, name.clipped, name.x + name.width <= panel.x + panel.width]).toEqual([platform, true, false, true]);
    await app.press("id:composer-agent");
    await app.waitFor("id:composer-agent:menu");
    expect(app.shows(`id:composer-agent:menu >> text:${LONG}`)).toBe(false);
  }
});
