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

test("cached thinking levels show a Level picker only for matching cached models, reset on model switch, and hide in Swarm", async () => {
  const plain = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await plain.waitFor("id:composer-agent");
  expect(plain.shows("id:composer-level")).toBe(false);

  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft-levels" } });
  await app.waitFor("id:composer-level");
  expect(app.shows("id:composer-level >> text:Level")).toBe(true);
  expect(app.shows("text:level:none")).toBe(true);

  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  expect(app.accessibility("id:composer-level:item:0")!.label).toBe("Default");
  expect(app.accessibility("id:composer-level:item:3")!.label).toBe("High");
  await app.press("id:composer-level:item:3");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  expect(app.shows("id:composer-level >> text:High")).toBe(true);
  expect(app.shows("text:level:high")).toBe(true);

  // Returning to Default clears the draft level.
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:0");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  expect(app.shows("text:level:none")).toBe(true);

  // Pick High again, then switch to sonnet (whose levels are not cached): picker hides and level resets.
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:3");
  await app.waitFor("text:level:high");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:1");
  await app.waitUntil(() => !app.shows("id:composer-level"));
  expect(app.shows("text:level:none")).toBe(true);

  // Switch back to opus, then toggle Swarm: level picker hides in Swarm mode.
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:0");
  await app.waitFor("id:composer-level");
  await app.press("role:checkbox[Swarm]");
  await app.waitUntil(() => !app.shows("id:composer-level"));
});

test("locked session displays its saved thinking level disabled even without a cached catalog", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "locked-level" } });
  await app.waitFor("id:composer-level");
  expect(app.accessibility("id:composer-level")!.disabled).toBe(true);
  expect(app.shows("id:composer-level >> text:high")).toBe(true);
});

test("Flow content column and Composer card share exact left edge and width at 320, 359, 360, and desktop", async () => {
  const cases = [
    { width: 320, height: 640, platform: "ios" as const, expectedPad: 12 },
    { width: 359, height: 640, platform: "ios" as const, expectedPad: 12 },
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
  expect(wBlock.x).toBe(12);
  expect(wBlock.width).toBe(296);
});

test("empty Agent/Workflow pickers stay disabled unless failed, then recover only their own catalog without refetching once loaded", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "empty-recovery" } });
  await app.waitFor("id:composer-agent");
  // While loading or loaded with 0 enabled agents, empty picker is disabled and cannot be pressed to fire requests.
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.enabled("id:composer-agent")).toBe(false);
  expect(app.shows("text:recover:0/0")).toBe(true);

  // Same for empty Workflow picker when not in failed state.
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.enabled("id:composer-workflow")).toBe(false);
  expect(app.shows("text:recover:0/0")).toBe(true);
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-agent");

  // Once catalog load fails (`canRecover*` becomes true), pickers enable and recover only their own catalog.
  await app.press("id:btn-fail-catalogs");
  await app.waitUntil(() => app.accessibility("id:composer-agent")!.disabled === false);
  await app.press("id:composer-agent");
  await app.waitFor("text:recover:1/0");
  await app.waitFor("id:composer-agent >> text:Claude Code / opus");

  // Once loaded, opening Agent picker opens the menu without firing another recovery or workflow fetch.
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
