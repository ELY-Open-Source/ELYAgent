import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 820, platform: "windows" } as const;
const CODEX_LEVELS = [{ id: "low", name: "Low" }, { id: "high", name: "High" }];

test("a role's model takes the agent's name for it once a slow probe brings the catalog (A103)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("text:gpt-5.4");
  await app.host.send("codex-catalog", CODEX_LEVELS);
  await app.waitFor("text:GPT-5.4");
  expect(app.shows("text:gpt-5.4")).toBe(false);
});

test("a role's level is a menu of the levels its agent's catalog lists, Default first, and saves (T187)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-role-level-1 >> text:high");
  await app.host.send("codex-catalog", CODEX_LEVELS);
  await app.waitFor("id:workflow-role-level-1 >> text:High");
  expect([app.accessibility("id:workflow-role-level-1")!.value, app.enabled("id:workflow-save")]).toEqual(["High", false]);

  await app.press("id:workflow-role-remove-2");
  await app.press("id:workflow-role-level-1");
  await app.waitFor("id:workflow-role-level-1:menu");
  const items = [0, 1, 2].map((i) => app.accessibility(`id:workflow-role-level-1:item:${i}`)!.label);
  expect([items, app.count("id:workflow-role-level-1:item:3")]).toEqual([["Default", "Low", "High"], 0]);
  await app.press("id:workflow-role-level-1:menu >> text:Low");
  await app.press("id:workflow-save");
  // The saved list from Core rebuilds the row under a new key.
  await app.waitFor("id:workflow-role-level-3 >> text:Low");

  await app.press("id:workflow-role-level-3");
  await app.press("id:workflow-role-level-3:menu >> text:Default");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-role-level-4 >> text:Default");
});

test("a saved level shows as written while the catalog is missing or lacks it, and stays unchanged in the draft (T187)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-role-level-1 >> text:high");
  await app.host.send("codex-catalog", [{ id: "low", name: "Low" }]);
  await app.waitFor("text:GPT-5.4");
  expect([app.shows("id:workflow-role-level-1 >> text:high"), app.enabled("id:workflow-save")]).toEqual([true, false]);
  await app.press("id:workflow-role-level-1");
  await app.waitFor("id:workflow-role-level-1:menu");
  expect(app.accessibility("id:workflow-role-level-1:item:2")).toMatchObject({ label: "high", selected: true });
  // The disabled writer's agent has no menu, but its level still shows.
  expect([app.shows("id:workflow-role-level-2 >> text:medium"), app.enabled("id:workflow-role-level-2")]).toEqual([true, false]);
});

test("Default is told apart from any level an agent may name, even a control character (T187)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-role-level-1 >> text:high");
  await app.host.send("codex-catalog", [{ id: "\u001f", name: "Odd" }]);
  await app.waitFor("text:GPT-5.4");
  await app.press("id:workflow-role-level-1");
  await app.press("id:workflow-role-level-1:menu >> text:Odd");
  await app.waitFor("id:workflow-role-level-1 >> text:Odd");
  await app.press("id:workflow-role-level-1");
  await app.press("id:workflow-role-level-1:menu >> text:Default");
  await app.waitFor("id:workflow-role-level-1 >> text:Default");
});

test("another agent keeps the level its catalog lists and drops one it does not (T187)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-role-level-1 >> text:high");
  await app.host.send("codex-catalog", [{ id: "low", name: "Low" }]);
  await app.press("id:workflow-role-agent-1");
  await app.press("id:workflow-role-agent-1:menu >> text:Codex");
  expect(app.shows("id:workflow-role-level-1 >> text:high")).toBe(true);

  await app.press("id:workflow-role-agent-1");
  await app.press("id:workflow-role-agent-1:menu >> text:Claude Code");
  await app.waitFor("id:workflow-role-level-1 >> text:High");
  await app.press("id:workflow-role-agent-1");
  await app.press("id:workflow-role-agent-1:menu >> text:Codex");
  await app.waitFor("id:workflow-role-level-1 >> text:Default");
});

test("a model other than the catalog's current one takes any of the agent's levels, and another model alone never changes the level (T187)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-role-level-1 >> text:high");
  // Codex's catalog is missing: its unlisted level survives a change of model.
  await app.press("id:workflow-role-model-1");
  await app.press("id:workflow-role-model-1:menu >> text:Default");
  await app.waitFor("id:workflow-role-model-1 >> text:Default");
  expect(app.shows("id:workflow-role-level-1 >> text:high")).toBe(true);

  await app.press("id:workflow-role-agent-1");
  await app.press("id:workflow-role-agent-1:menu >> text:Claude Code");
  await app.press("id:workflow-role-model-1");
  await app.press("id:workflow-role-model-1:menu >> text:Claude Sonnet 4.6");
  await app.waitFor("id:workflow-role-model-1 >> text:Claude Sonnet 4.6");
  expect(app.shows("id:workflow-role-level-1 >> text:High")).toBe(true);
  await app.press("id:workflow-role-level-1");
  await app.press("id:workflow-role-level-1:menu >> text:Max");
  await app.waitFor("id:workflow-role-level-1 >> text:Max");

  await app.press("id:workflow-role-model-1");
  await app.press("id:workflow-role-model-1:menu >> text:Claude Opus 4.6");
  await app.waitFor("id:workflow-role-model-1 >> text:Claude Opus 4.6");
  expect(app.shows("id:workflow-role-level-1 >> text:Max")).toBe(true);
});

test("built-in ely is editable in place (name locked, delete hidden) and can be duplicated", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");
  expect(app.spanStyle("id:workflow-builtin-ely >> text:Built-in").lineHeight).toBe(16);

  expect(app.enabled("id:workflow-name")).toBe(false);
  expect(app.value("id:workflow-name")).toBe("ely");
  expect(app.shows("id:workflow-delete")).toBe(false);
  expect(app.shows("id:workflow-set-default")).toBe(false);
  expect(app.shows("id:workflow-builtin-ely")).toBe(true);
  expect(app.shows("id:workflow-default-ely")).toBe(true);

  // An older ely file's main line is not a row: the composer picks main.
  expect(app.shows("text:main")).toBe(false);
  expect(app.shows("id:workflow-role-name-1")).toBe(true);

  // Remove disabled writer role (agy) and update ely prompt in place, then save.
  await app.press("id:workflow-role-remove-2");
  await app.type("id:workflow-prompt", " Updated default prompt.");
  await app.press("id:workflow-save");
  await app.waitUntil(() => !app.enabled("id:workflow-save"));
  expect(app.shows("id:workflow-builtin-ely")).toBe(true);
  expect(app.shows("id:workflow-default-ely")).toBe(true);

  // Duplicate built-in ely into an editable copy.
  await app.press("id:workflow-duplicate");
  await app.waitFor("id:workflow-cancel");
  expect(app.value("id:workflow-name")).toBe("ely-copy");
  expect(app.enabled("id:workflow-name")).toBe(true);

  // Cancel returns to built-in ely.
  await app.press("id:workflow-cancel");
  await app.waitUntil(() => app.value("id:workflow-name") === "ely");
  expect(app.enabled("id:workflow-name")).toBe(false);
});

test("create workflow with custom role tester, save, set default preserves concurrent edits, rename, and delete", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");

  await app.type("id:workflow-name", "qa-flow");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-name-3");
  await app.type("id:workflow-role-name-3", "tester");
  await app.type("id:workflow-prompt", "Initial prompt.");
  await app.press("id:workflow-save");

  await app.waitFor("id:workflow-item-qa-flow");
  expect(app.accessibility("id:composer-workflow-names")!.label).toBe("names:ely,qa-flow");
  expect(app.accessibility("id:composer-default-workflow")!.label).toBe("default:ely");

  // Hold A's default_only save in flight, let B edit qa-flow's prompt on Core, then release A; Core preserves B's prompt.
  await app.press("id:fixture-hold-save");
  await app.press("id:workflow-set-default");
  await app.press("id:fixture-external-edit-qa");
  await app.press("id:fixture-release-save");
  await app.waitFor("id:workflow-default-qa-flow");
  expect(app.accessibility("id:composer-default-workflow")!.label).toBe("default:qa-flow");
  expect(app.accessibility("id:server-qa-prompt")!.label).toBe("qa-prompt:Updated by client B.");

  // Rename qa-flow -> verify-flow while keeping default mark.
  await app.clear("id:workflow-name");
  await app.type("id:workflow-name", "verify-flow");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-item-verify-flow");
  expect(app.shows("id:workflow-item-qa-flow")).toBe(false);
  expect(app.shows("id:workflow-default-verify-flow")).toBe(true);
  expect(app.accessibility("id:composer-default-workflow")!.label).toBe("default:verify-flow");

  // Switch back to built-in ely and restore it as default.
  await app.press("id:workflow-item-ely");
  await app.waitFor("id:workflow-set-default");
  await app.press("id:workflow-set-default");
  await app.waitFor("id:workflow-default-ely");
  expect(app.accessibility("id:composer-default-workflow")!.label).toBe("default:ely");

  // Delete verify-flow.
  await app.press("id:workflow-item-verify-flow");
  await app.waitFor("id:workflow-delete");
  await app.press("id:workflow-delete");
  await app.waitFor("id:workflow-editor");
  expect(app.shows("id:workflow-item-verify-flow")).toBe(false);
  expect(app.accessibility("id:composer-workflow-names")!.label).toBe("names:ely");
});

test("Worker role dropdown excludes disabled and main-only agents, and external model disable blocks save and updates dropdown", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-agent-3");

  // Open Worker role's agent picker: Claude Code and Codex appear; main-only `pi` and disabled `Antigravity` do not.
  await app.press("id:workflow-role-agent-3");
  await app.waitFor("id:workflow-role-agent-3:menu");
  expect(app.shows("id:workflow-role-agent-3:menu >> text:Claude Code")).toBe(true);
  expect(app.shows("id:workflow-role-agent-3:menu >> text:Codex")).toBe(true);
  expect(app.shows("id:workflow-role-agent-3:menu >> text:Antigravity")).toBe(false);
  expect(app.shows("id:workflow-role-agent-3:menu >> text:pi")).toBe(false);
  await app.press("id:workflow-role-agent-3:menu >> text:Claude Code");

  // Pick claude-sonnet-4-6 on the Worker role, then externally disable it while editor stays open.
  await app.press("id:workflow-role-model-3");
  await app.waitFor("id:workflow-role-model-3:menu");
  await app.press("id:workflow-role-model-3:menu >> text:Claude Sonnet 4.6");

  expect([app.shows("id:workflow-role-model-3 >> text:Claude Sonnet 4.6"), app.accessibility("id:workflow-role-model-3")!.value]).toEqual([true, "Claude Sonnet 4.6, claude-sonnet-4-6"]);
  await app.type("id:workflow-name", "model-check");
  await app.type("id:workflow-role-name-3", "reviewer");
  await app.press("id:fixture-external-disable-sonnet");

  // Attempting to Save refreshes agents and rejects the now-disabled model.
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-form-error");
  expect(app.shows("id:workflow-item-model-check")).toBe(false);

  // Re-opening Model picker no longer lists claude-sonnet-4-6; choosing Default lets Save succeed.
  await app.press("id:workflow-role-model-3");
  await app.waitFor("id:workflow-role-model-3:menu");
  expect(app.shows("id:workflow-role-model-3:menu >> text:Claude Opus 4.6")).toBe(true);
  expect(app.shows("id:workflow-role-model-3:menu >> text:Claude Sonnet 4.6")).toBe(false);
  await app.press("id:workflow-role-model-3:menu >> text:Default");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-item-model-check");
});

test("stale reconnect load cannot overwrite a rename completed while load was in flight", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.type("id:workflow-name", "old-flow");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-item-old-flow");

  // Trigger a reconnect whose workflows.list snapshot (`old-flow`) is held in flight.
  await app.press("id:fixture-reconnect-held");
  await app.wait(40);

  // Rename old-flow -> renamed-flow while the reconnect list is still pending.
  await app.clear("id:workflow-name");
  await app.type("id:workflow-name", "renamed-flow");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-item-renamed-flow");

  // Release the stale reconnect load; page must keep renamed-flow.
  await app.press("id:fixture-release-load");
  await app.wait(60);
  expect(app.shows("id:workflow-item-renamed-flow")).toBe(true);
  expect(app.shows("id:workflow-item-old-flow")).toBe(false);
});

test("typing main into a Worker role keeps it editable and reports the name as invalid, since the composer picks main", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.type("id:workflow-name", "dup-role");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-name-3");
  await app.type("id:workflow-role-name-3", "main");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-form-error");

  await app.clear("id:workflow-role-name-3");
  await app.type("id:workflow-role-name-3", "reviewer");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-item-dup-role");
});

test("closing Settings mid-save still updates Composer workflows when Core replies", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.type("id:workflow-name", "async-flow");

  await app.press("id:fixture-hold-save");
  await app.press("id:workflow-save");
  await app.press("id:fixture-toggle-settings");
  await app.waitFor("id:composer-workflow");

  await app.press("id:fixture-release-save");
  await app.waitUntil(() => app.accessibility("id:composer-workflow-names")!.label === "names:ely,async-flow");
  expect(app.accessibility("id:composer-workflow-names")!.label).toBe("names:ely,async-flow");
});

test("role row wraps cleanly within minimum 720px desktop pane width (440px Settings pane -> 392px content)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", { width: 440, height: 760, platform: "windows" });
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-remove-3");

  const row = app.layout("id:workflow-role-3")!;
  const level = app.layout("id:workflow-role-level-3")!;
  const remove = app.layout("id:workflow-role-remove-3")!;

  expect(level.width).toBeGreaterThanOrEqual(80);
  expect(remove.width).toBeGreaterThanOrEqual(24);
  expect(level.x + level.width).toBeLessThanOrEqual(row.x + row.width + 1);
  expect(remove.x + remove.width).toBeLessThanOrEqual(row.x + row.width + 1);
});

test("Duplicate stays disabled until initial agents.list arrives so copied roles are not cleared", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  // Close settings, arm a held agents.list, then reopen settings: workflows.list lands first while agents.list is still pending.
  await app.press("id:fixture-toggle-settings");
  await app.waitFor("id:composer-workflow");
  await app.press("id:fixture-hold-agents");
  await app.press("id:fixture-toggle-settings");
  await app.waitFor("id:workflow-editor");

  expect(app.enabled("id:workflow-duplicate")).toBe(false);
  expect(app.enabled("id:workflows-new")).toBe(false);

  // Once agents.list resolves, Duplicate unlocks and keeps enabled claude/codex roles intact.
  await app.press("id:fixture-release-agents");
  await app.waitUntil(() => app.enabled("id:workflow-duplicate"));
  await app.press("id:workflow-duplicate");
  await app.waitFor("id:workflow-editor");
  expect(app.shows("text:Codex")).toBe(true);
  expect(app.shows("text:gpt-5.4")).toBe(true);
});

test("320 pt phone WorkflowsPage fits the selector pill and read-only role rows (A89)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", { width: 320, height: 640, platform: "ios" });
  await app.waitFor("id:workflow-editor");
  for (const id of ["workflow-item-ely", "workflow-name", "workflow-role-name-1", "workflow-role-agent-1", "workflow-role-model-1", "workflow-role-level-1"]) {
    const rect = app.layout(`id:${id}`)!;
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
  }
  // Built-in ely shows Built-in / Default once in the selector strip, never duplicated in the read-only header.
  expect(app.count("text:Built-in")).toBe(1);
  expect(app.count("text:Default")).toBe(1);
});

test("64-char workflow name truncates inside pill in a 390 pt window without clipping or overlapping New workflow", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", { width: 390, height: 844, platform: "windows" });
  await app.waitFor("id:workflow-editor");

  const longName = "w".repeat(64);
  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.type("id:workflow-name", longName);
  await app.press("id:workflow-save");
  await app.waitFor(`id:workflow-item-${longName}`);

  const pill = app.layout(`id:workflow-item-${longName}`)!;
  const newBtn = app.layout("id:workflows-new")!;
  expect(pill.x).toBeGreaterThanOrEqual(0);
  expect(pill.x + pill.width).toBeLessThanOrEqual(390);
  expect(pill.clipped).toBe(false);
  const separated =
    pill.x + pill.width <= newBtn.x ||
    newBtn.x + newBtn.width <= pill.x ||
    pill.y + pill.height <= newBtn.y ||
    newBtn.y + newBtn.height <= pill.y;
  expect(separated).toBe(true);
});

test("a failed agents refresh offers no stale agents or models until a refresh succeeds (T35 (2))", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.press("id:fixture-fail-agents");
  await app.press("id:workflow-role-add");
  await app.waitFor("text:No Worker agents");
  await app.waitFor("id:workflows-page-error");

  await app.press("id:workflow-role-agent-3");
  await app.waitUntil(() => !app.shows("text:No Worker agents"));
  await app.press("id:workflow-role-agent-3");
  await app.waitFor("id:workflow-role-agent-3:menu");
  expect(app.shows("id:workflow-role-agent-3:menu >> text:Codex")).toBe(true);
});

test("while the latest agents list failed Duplicate stays off, and once a refresh succeeds the copy keeps each role's agent (T35 (2))", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");
  expect(app.shows("id:workflow-role-agent-1 >> text:Codex")).toBe(true);
  await app.press("id:fixture-fail-agents");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflows-page-error");
  expect(app.enabled("id:workflow-duplicate")).toBe(false);

  await app.press("id:workflow-role-agent-3");
  await app.waitUntil(() => app.enabled("id:workflow-duplicate"));
  await app.press("id:workflow-role-remove-3");
  await app.press("id:workflow-duplicate");
  await app.waitFor("id:workflow-cancel");
  expect(app.value("id:workflow-name")).toBe("ely-copy");
  expect([app.shows("id:workflow-editor >> text:Codex"), app.shows("id:workflow-editor >> text:gpt-5.4")]).toEqual([true, true]);
});

test("a machine whose agents list failed stays unknown, cache included, across a switch away and back until its list succeeds (T35 (2))", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");
  await app.press("id:fixture-mac-online");
  await app.press("id:fixture-fail-agents");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflows-page-error");
  expect(app.enabled("id:workflow-duplicate")).toBe(false);
  await app.press("id:workflow-role-remove-3");

  for (const machine of ["MacBook", "RaidenMei"]) {
    if (machine === "RaidenMei") await app.press("id:fixture-hold-agents");
    await app.press("id:settings-machine-select");
    await app.waitFor("id:settings-machine-select:menu");
    await app.press(`id:settings-machine-select:menu >> text:${machine}`);
    await app.waitUntil(() => !app.shows("id:settings-machine-select:menu"));
  }
  await app.waitFor("id:workflow-editor");
  await app.wait(60);
  expect(app.shows("id:workflow-duplicate") && app.enabled("id:workflow-duplicate")).toBe(false);
  // The stale cache does not count as loaded: nothing that reads the agents is offered.
  expect(app.enabled("id:workflows-new")).toBe(false);
  await app.press("id:fixture-release-agents");
  await app.waitUntil(() => app.enabled("id:workflow-duplicate"));
});

test("clicking an empty Worker agent picker refreshes agents live", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  // Disable Worker agents so only main-only `pi` remains enabled.
  await app.press("id:fixture-only-main");
  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-agent-3");
  await app.waitFor("text:No Worker agents");

  // Another client enables Codex (Worker-capable); clicking the empty Worker agent cell refreshes agents and unlocks Codex.
  await app.press("id:fixture-enable-worker");
  await app.press("id:workflow-role-agent-3");
  await app.waitUntil(() => !app.shows("text:No Worker agents"));
  await app.press("id:workflow-role-agent-3");
  await app.waitFor("id:workflow-role-agent-3:menu");
  expect(app.shows("id:workflow-role-agent-3:menu >> text:Codex")).toBe(true);
});

test("a phone shows the workflow read-only: no new, save, default, duplicate, delete or add-role keys (A89, T163)", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await app.waitFor("id:workflow-editor");
  for (const id of ["workflows-new", "workflow-save", "workflow-set-default", "workflow-duplicate", "workflow-delete", "workflow-role-add"]) expect(app.count(`id:${id}`)).toBe(0);
  expect([app.shows("id:workflow-role-level-1 >> text:high"), app.enabled("id:workflow-role-level-1")]).toEqual([true, false]);
});

test("T208: touching a read-only role cell on a phone, or tabbing over the cells on the desktop, reads no agents; opening a menu does", async () => {
  const phone = await open("./WorkflowsPage.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await phone.waitFor("id:workflow-role-agent-1");
  const lists = (app: typeof phone) => app.accessibility("id:agent-lists")!.label;
  const before = lists(phone);
  for (const cell of ["agent", "model", "level"]) await phone.touch([{ id: 1, actions: [{ type: "down", target: `id:workflow-role-${cell}-1` }, { type: "up" }] }]);
  expect(lists(phone)).toBe(before);

  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-role-agent-1");
  const loaded = Number(lists(app));
  for (let i = 0; i < 25; i++) await app.keyboard.press("tab");
  expect(Number(lists(app))).toBe(loaded);
  await app.press("id:workflow-role-agent-1");
  await app.waitFor("id:workflow-role-agent-1:menu");
  expect(Number(lists(app))).toBe(loaded + 1);
});
