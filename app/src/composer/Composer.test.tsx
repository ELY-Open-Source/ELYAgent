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

test("checking Swarm adds a workflow dropdown defaulting to the default workflow beside the agent/model picker that picks main, and New resets all draft fields", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "draft-readonly-send" } });
  await app.waitFor("role:checkbox[Swarm]");
  expect(app.shows("id:composer-agent")).toBe(true);
  expect(app.shows("id:composer-workflow")).toBe(false);

  await app.type("id:composer-input", "first prompt");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("role:checkbox[Goal]");
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.shows("id:composer-agent")).toBe(true);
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

test("running session keeps same-agent model picker live while locking Swarm, shows Stop beside Send, keeps Send enabled, and allows live Goal toggle", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:composer-stop");
  expect(app.accessibility("id:composer-agent")!.label).toBe("Model");
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(false);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-goal")!.disabled).toBe(false);
  expect(app.accessibility("id:composer-goal")!.role).toBe("button");

  await app.type("id:composer-input", "queue while running");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);
  await app.press("id:composer-send");
  await app.waitFor('text:sent:s1:"queue while running"');

  // Existing running session with Goal ON opens the Goal menu: Replace is disabled while running, Turn off works.
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:0")!.label).toBe("Replace Goal");
  expect(app.accessibility("id:composer-goal:item:0")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-goal:item:1")!.label).toBe("Turn off Goal");
  expect(app.accessibility("id:composer-goal:item:1")!.disabled).toBe(false);
  await expect(app.press("id:composer-goal:item:0")).rejects.toThrow(/disabled/);
  expect(app.shows("id:composer-goal:menu")).toBe(true);
  await app.press("id:composer-goal:item:1");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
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

test("cached thinking levels show a Level picker only for matching cached models, reset on model switch, and stay in Swarm", async () => {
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

  // Switch back to opus, then toggle Swarm: the level picker stays, since the chosen model is main.
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:0");
  await app.waitFor("id:composer-level");
  await app.press("role:checkbox[Swarm]");
  await app.waitFor("id:composer-workflow");
  expect(app.shows("id:composer-level")).toBe(true);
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

test("existing session unlocks same-agent model and level switching, clears level on model switch, ignores same selection, and surfaces config errors", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "existing-config" } });
  await app.waitFor("id:composer-agent");
  await app.waitFor("id:composer-level");
  expect(app.accessibility("id:composer-agent")!.label).toBe("Model");
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(false);
  expect(app.accessibility("id:composer-level")!.disabled).toBe(false);

  // Model menu lists ONLY current agent's enabled models, hiding other enabled agents like OpenCode.
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("id:composer-agent:menu >> text:opus")).toBe(true);
  expect(app.shows("id:composer-agent:menu >> text:sonnet")).toBe(true);
  expect(app.shows("id:composer-agent:menu >> text:OpenCode")).toBe(false);

  // Re-selecting already-active opus is a no-op and preserves level.
  await app.press("id:composer-agent:item:0");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:cfg:")).toBe(true);
  expect(app.shows("text:level:high")).toBe(true);

  // Switching level to Low and then Default calls onConfig without changing model.
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:1");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  expect(app.shows("text:cfg:opus/low")).toBe(true);
  expect(app.shows("text:level:low")).toBe(true);

  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:0");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  expect(app.shows("text:cfg:opus/low,opus/none")).toBe(true);
  expect(app.shows("text:level:none")).toBe(true);

  // Set High again, then switch model to sonnet: level clears to null and level picker hides (uncached for sonnet).
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:3");
  await app.waitUntil(() => app.shows("text:level:high"));

  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:1");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.shows("text:cfg:opus/low,opus/none,opus/high,sonnet/none")).toBe(true);
  expect(app.shows("text:pick:claude/sonnet")).toBe(true);
  expect(app.shows("text:level:none")).toBe(true);
  expect(app.shows("id:composer-level")).toBe(false);

  // Config failure surfaces inline composer.error.config_failed without mutating displayed model.
  await app.press("id:btn-fail-config");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:0");
  await app.waitFor("id:composer-error");
  expect(app.shows("text:Failed to update model or level")).toBe(true);
  expect(app.shows("text:pick:claude/sonnet")).toBe(true);

  // Offline disables the model picker.
  await app.press("id:btn-offline");
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);

  // Existing session on an agent with zero enabled models keeps model picker disabled.
  const noModels = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "existing-no-models" } });
  await noModels.waitFor("id:composer-agent");
  expect(noModels.accessibility("id:composer-agent")!.label).toBe("Model");
  expect(noModels.accessibility("id:composer-agent")!.disabled).toBe(true);
});

test("mid-session config blocks Send, Continue, and Goal while in flight, isolates pending state across machines on offline, and keeps actions error visible until switch", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "existing-config-async" } });
  await app.waitFor("id:composer-agent");
  await app.waitFor("id:composer-level");
  await app.waitFor("id:continue");
  await app.type("id:composer-input", "hello");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);
  expect(app.accessibility("id:continue")!.disabled).toBe(false);

  // While session.config is in flight, Send, Continue, Goal, Model, and Level are all disabled.
  await app.press("id:btn-hold-config");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:1");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-level")!.disabled).toBe(true);

  // Switching to another machine (`remote`) and taking `remote` offline must NOT clear `local`'s in-flight pendingConfig!
  await app.press("id:btn-remote");
  await app.press("id:btn-remote-offline");
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  await app.press("id:btn-local");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);

  // Rejecting via real createSessionActions leaves composer-error visible (never self-wiped by selection effect) and re-enables Send & Continue.
  await app.press("id:btn-reject-config");
  await app.waitFor("id:composer-error");
  await app.wait(40);
  expect(app.shows("id:composer-error")).toBe(true);
  expect(app.shows("text:Failed to update model or level")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);
  expect(app.accessibility("id:continue")!.disabled).toBe(false);
  expect(app.shows("id:composer-agent >> text:Claude Code / opus")).toBe(true);

  // Switching session clears the inline error; switching back stays clean.
  await app.press("id:btn-s2");
  await app.waitUntil(() => !app.shows("id:composer-error"));
  await app.press("id:btn-s1");
  expect(app.shows("id:composer-error")).toBe(false);

  // Successful config commit unlocks Send, Continue, and follow-up Level edits cleanly.
  await app.press("id:btn-unhold-config");
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:1");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  await app.waitFor("text:cfg:sonnet/none");
  expect(app.shows("id:composer-agent >> text:Claude Code / sonnet")).toBe(true);
  expect(app.accessibility("id:continue")!.disabled).toBe(false);

  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:3");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await app.waitFor("text:cfg:sonnet/none,sonnet/high");
  expect(app.shows("id:composer-level >> text:High")).toBe(true);
  await app.press("id:continue");
  await app.waitFor("text:cont:1");
});

test("existing Goal session Replace/Off menu enforces running vs retrying guard, verifies keyboard skip and selection, locks Send/Continue while pending, auto-closes via async state without outside press, and surfaces goal_failed", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "existing-goal" } });
  await app.waitFor("id:composer-goal");
  await app.type("id:composer-input", "new goal prompt");

  // Active running turn: Replace is disabled, focus starts past it on Turn off Goal and Enter executes it.
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:0")!.disabled).toBe(true);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  await app.waitFor("text:gcalls:off");
  await app.waitFor("text:goal:false");

  // Re-enable Goal and enter retry wait (`status: running, retrying: true`): Replace Goal is ENABLED; Down selects Turn off, Up returns to Replace.
  await app.press("role:checkbox[Goal]");
  await app.waitFor("text:goal:true");
  await app.press("id:btn-retrying-on");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:0")!.disabled).toBe(false);
  await app.keyboard.press("down");
  await app.keyboard.press("up");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  await app.waitFor("text:gcalls:off,on,replace");

  // Retry wait wakes into an active turn while the menu is OPEN (via fixture shortcut, no outside press): Replace disables live and focus shifts to Turn off Goal.
  await app.press("id:btn-retrying-on");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:0")!.disabled).toBe(false);
  await app.keyboard.press("ctrl+1");
  await app.waitUntil(() => app.accessibility("id:composer-goal:item:0")?.disabled === true);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  await app.waitFor("text:gcalls:off,on,replace,off");

  // Transition to stuck with Goal ON: holding session.goal locks Send, Continue, Model, and Goal; rejection shows goal_failed.
  await app.press("role:checkbox[Goal]");
  await app.waitFor("text:goal:true");
  await app.press("id:btn-status-stuck");
  await app.waitFor("id:continue");
  await app.press("id:btn-hold-goal");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:0")!.disabled).toBe(false);
  await app.press("id:composer-goal:item:0");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-goal")!.disabled).toBe(true);

  await app.press("id:btn-reject-goal");
  await app.waitFor("id:composer-error");
  await app.wait(30);
  expect(app.shows("text:Failed to update Goal")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);
  expect(app.accessibility("id:continue")!.disabled).toBe(false);

  // Unheld Replace Goal succeeds, clears error, and resets stuck -> waiting.
  await app.press("id:btn-unhold-goal");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  await app.press("id:composer-goal:item:0");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  await app.waitFor("text:gcalls:off,on,replace,off,on,replace");
  await app.waitFor("text:st:waiting");
  expect(app.shows("id:composer-error")).toBe(false);

  // Deterministic state changes while the menu is OPEN (via fixture shortcut, ZERO pointer press outside) prove GoalControl's own state guard closes the menu.
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  await app.keyboard.press("ctrl+2");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  await app.press("id:btn-s1");

  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  await app.keyboard.press("ctrl+3");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");

  await app.press("role:checkbox[Goal]");
  await app.waitFor("text:goal:true");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  await app.keyboard.press("ctrl+4");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
});

test("existing session opens Swarm workflow chooser directly, allows re-selecting active workflow, locks controls during Continue and pending Swarm, and surfaces busy vs generic errors", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "existing-swarm" } });
  await app.waitFor("id:composer-agent");
  await app.waitFor("id:composer-level");
  await app.waitFor("id:continue");
  await app.type("id:composer-input", "hi");
  expect(app.shows("id:composer-workflow")).toBe(false);
  expect(app.accessibility("id:composer-swarm")!.disabled).toBe(false);

  // Non-Swarm existing session opens the workflow chooser directly (can pick "fast" even when default "ely" is unusable) and keeps Model + Level pickers visible.
  await app.press("id:composer-swarm");
  await app.waitFor("id:composer-swarm:menu");
  await app.press("id:composer-swarm:item:0");
  await app.waitFor("text:scalls:fast");
  await app.waitFor("id:composer-workflow");
  expect(app.shows("id:composer-agent")).toBe(true);
  expect(app.shows("id:composer-level")).toBe(true);
  expect(app.shows("id:composer-workflow >> text:fast")).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.checked).toBe("true");

  // Re-selecting the active workflow ("fast") still sends session.swarm so Core can apply disk edits while preserving unchanged Worker seats.
  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  expect(app.accessibility("id:composer-workflow:item:2")!.label).toBe("Turn off Swarm");
  await app.press("id:composer-workflow:item:0");
  await app.waitFor("text:scalls:fast,fast");

  // Switching to "ely" works, and selecting "Turn off Swarm" turns Swarm off.
  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.press("id:composer-workflow:item:1");
  await app.waitFor("text:scalls:fast,fast,ely");
  expect(app.shows("id:composer-workflow >> text:ely")).toBe(true);

  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.press("id:composer-workflow:item:2");
  await app.waitFor("text:scalls:fast,fast,ely,off");
  expect(app.shows("id:composer-workflow")).toBe(false);

  // Re-enable Swarm ("ely"), hold Continue (`session.send`), and verify Continue locks Swarm/Workflow/Send/Config/Continue while in flight.
  await app.press("id:composer-swarm");
  await app.waitFor("id:composer-swarm:menu");
  await app.press("id:composer-swarm:item:1");
  await app.waitFor("text:scalls:fast,fast,ely,off,ely");
  await app.press("id:btn-hold-send");
  await app.press("id:continue");
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-level")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  await app.press("id:btn-resolve-send");
  await app.waitFor("text:cont:1");
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(false);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(false);

  // Hold next Swarm mutation and verify Send/Continue/Model/Level/Goal/Workflow/Swarm all lock while pending.
  await app.press("id:btn-hold-swarm");
  await app.press("role:checkbox[Swarm]");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-level")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);

  // Worker-running rejection surfaces composer.error.swarm_busy and restores controls cleanly.
  await app.press("id:btn-swarm-busy");
  await app.waitFor("id:composer-error");
  expect(app.shows("text:Cannot change Swarm while a Worker is running")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);
  expect(app.accessibility("id:continue")!.disabled).toBe(false);

  // Generic rejection surfaces composer.error.swarm_failed.
  await app.press("role:checkbox[Swarm]");
  await app.press("id:btn-swarm-fail");
  await app.waitFor("text:Failed to update Swarm");

  // Running state (via shortcut while workflow menu is open) and session switch (ctrl+2) auto-close the workflow menu; retrying keeps Swarm disabled.
  await app.press("id:btn-unhold-swarm");
  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.keyboard.press("ctrl+2");
  await app.waitUntil(() => !app.shows("id:composer-workflow:menu"));
  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.keyboard.press("ctrl+5");
  await app.waitUntil(() => !app.shows("id:composer-workflow:menu"));
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
  await app.press("id:btn-retrying-on");
  expect(app.accessibility("id:composer-workflow")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
});

test("existing session recovers failed workflows.list from both non-Swarm SwarmControl and active Swarm workflow menu", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "existing-swarm-empty" } });
  await app.waitFor("id:composer-swarm");
  expect(app.accessibility("id:composer-swarm")!.disabled).toBe(false);

  // Non-Swarm state with failed initial workflows.list: pressing Swarm triggers workflow recovery instead of being deadlocked disabled.
  await app.press("id:composer-swarm");
  await app.waitFor("text:recover:0/1");
  await app.press("id:composer-swarm");
  await app.waitFor("id:composer-swarm:menu");
  await app.press("id:composer-swarm:item:0");
  await app.waitFor("text:scalls:fast");
  await app.waitFor("id:composer-workflow");

  // Active Swarm state with failed workflows.list: opening workflow picker shows Turn off Swarm AND triggers workflow recovery, repopulating choices.
  await app.press("id:btn-empty-workflows-fail");
  await app.press("id:composer-workflow");
  await app.waitFor("id:composer-workflow:menu");
  await app.waitFor("text:recover:0/2");
  await app.waitFor("id:composer-workflow:item:2");
  expect(app.accessibility("id:composer-workflow:item:0")!.label).toBe("fast");
  expect(app.accessibility("id:composer-workflow:item:2")!.label).toBe("Turn off Swarm");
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

test("reduced motion preserves 75+75ms closing cross-fade on pending existing-session picks while clearing immediately on session switch or offline", async () => {
  // 1. Existing-session model switch (Picker): pendingConfig keeps closing cross-fade alive at 30ms, blocks second picks, and settles by 160ms.
  const cfg = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "existing-config-async" } });
  await cfg.waitFor("id:composer-agent");
  cfg.clock!.pause();
  await cfg.press("id:btn-hold-config");
  await cfg.press("id:composer-agent");
  await cfg.clock!.runFor(160);
  expect(cfg.shows("id:composer-agent:menu")).toBe(true);
  await cfg.press("id:composer-agent:item:1");
  await cfg.clock!.runFor(30);
  expect(cfg.shows("id:composer-agent:menu")).toBe(true);
  await cfg.clock!.runFor(130);
  expect(cfg.shows("id:composer-agent:menu")).toBe(false);
  expect(cfg.accessibility("id:composer-agent")!.disabled).toBe(true);

  // 2. Existing-session Goal Turn off (GoalControl): pendingGoal keeps closing fade alive at 30ms, while session switch (ctrl+2) clears immediately.
  const goal = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "existing-goal" } });
  await goal.waitFor("id:composer-goal");
  goal.clock!.pause();
  await goal.press("id:btn-hold-goal");
  await goal.press("id:composer-goal");
  await goal.clock!.runFor(160);
  expect(goal.shows("id:composer-goal:menu")).toBe(true);
  await goal.press("id:composer-goal:item:1");
  await goal.clock!.runFor(30);
  expect(goal.shows("id:composer-goal:menu")).toBe(true);
  await goal.keyboard.press("ctrl+2");
  expect(goal.shows("id:composer-goal:menu")).toBe(false);

  // 3. Existing-session Swarm workflow enable (SwarmControl): pendingSwarm keeps closing fade alive at 30ms, while going offline clears immediately.
  const swarm = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "existing-swarm" } });
  await swarm.waitFor("id:composer-swarm");
  swarm.clock!.pause();
  await swarm.press("id:btn-hold-swarm");
  await swarm.press("id:composer-swarm");
  await swarm.clock!.runFor(160);
  expect(swarm.shows("id:composer-swarm:menu")).toBe(true);
  await swarm.press("id:composer-swarm:item:0");
  await swarm.clock!.runFor(30);
  expect(swarm.shows("id:composer-swarm:menu")).toBe(true);
  await swarm.press("id:btn-offline");
  expect(swarm.shows("id:composer-swarm:menu")).toBe(false);

  // 4. Existing-session composer-workflow immediate "Turn off Swarm" (unheld reply): keeps menu mounted for 75ms fade-out, unmounts cleanly after 75ms, and moves focus to composer-swarm.
  const wf = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "existing-swarm" } });
  await wf.waitFor("id:composer-swarm");
  wf.clock!.pause();
  await wf.press("id:composer-swarm");
  await wf.clock!.runFor(160);
  await wf.press("id:composer-swarm:item:0");
  await wf.clock!.runFor(160);
  expect(wf.shows("id:composer-workflow")).toBe(true);
  await wf.press("id:composer-workflow");
  await wf.clock!.runFor(160);
  expect(wf.shows("id:composer-workflow:menu")).toBe(true);
  const menuHeightBefore = wf.layout("id:composer-workflow:menu")!.height;
  const triggerWidthBefore = wf.layout("id:composer-workflow")!.width;
  await wf.press("id:composer-workflow:item:2");
  await wf.waitFor("text:scalls:fast,off");
  await wf.clock!.runFor(30);
  expect(wf.shows("id:composer-workflow:menu")).toBe(true);
  expect(wf.shows("id:composer-workflow:item:2")).toBe(true);
  expect(wf.layout("id:composer-workflow:menu")!.height).toBe(menuHeightBefore);
  expect(wf.layout("id:composer-workflow")!.width).toBe(triggerWidthBefore);
  await wf.clock!.runFor(60);
  expect(wf.shows("id:composer-workflow:menu")).toBe(false);
  expect(wf.shows("id:composer-workflow")).toBe(false);
  // Keyboard focus transferred from the vanished workflow trigger to composer-swarm: pressing Enter opens its menu.
  await wf.keyboard.press("enter");
  await wf.clock!.runFor(160);
  expect(wf.shows("id:composer-swarm:menu")).toBe(true);

  // 5. Mid-fade-in resolve at 90ms (75..150ms half) on GoalControl completes cleanly without errors or reopening.
  const goal90 = await open("./Composer.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true, storage: { scenario: "existing-goal" } });
  await goal90.waitFor("id:composer-goal");
  goal90.clock!.pause();
  await goal90.press("id:btn-hold-goal");
  await goal90.press("id:composer-goal");
  await goal90.clock!.runFor(160);
  await goal90.press("id:composer-goal:item:1");
  await goal90.clock!.runFor(90);
  expect(goal90.shows("id:composer-goal:menu")).toBe(false);
  await goal90.press("id:btn-resolve-goal");
  await goal90.clock!.runFor(80);
  expect(goal90.accessibility("role:checkbox[Goal]")!.checked).toBe("false");
});

test("the Goal menu sets a turn limit and a token budget, one checked row per group", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:composer-goal");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:2")!.label).toBe("Unlimited");
  expect(app.accessibility("id:composer-goal:item:2")!.selected).toBe(true);
  expect(app.accessibility("id:composer-goal:item:4")!.label).toBe("50 turns");
  expect(app.accessibility("id:composer-goal:item:6")!.selected).toBe(true);
  await app.press("id:composer-goal:item:4");
  await app.waitFor("text:gcalls:limit:50:-");
  await app.waitUntil(() => !app.shows("id:composer-goal:menu"));
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:4")!.selected).toBe(true);
  expect(app.accessibility("id:composer-goal:item:2")!.selected).toBe(false);
  expect(app.accessibility("id:composer-goal:item:8")!.label).toBe("5M tokens");
  await app.press("id:composer-goal:item:8");
  await app.waitFor("text:gcalls:limit:50:-,limit:50:5000000");
});

test("a Goal limit outside the presets shows as its own checked row", async () => {
  const app = await open("./Composer.fixture.tsx", { ...VIEW, storage: { scenario: "running", limit: "3" } });
  await app.waitFor("id:composer-goal");
  await app.press("id:composer-goal");
  await app.waitFor("id:composer-goal:menu");
  expect(app.accessibility("id:composer-goal:item:3")!.label).toBe("3 turns");
  expect(app.accessibility("id:composer-goal:item:3")!.selected).toBe(true);
  expect(app.accessibility("id:composer-goal:item:2")!.selected).toBe(false);
});
