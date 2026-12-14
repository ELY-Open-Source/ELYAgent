import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 820, platform: "windows" } as const;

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

  // Remove disabled writer role (agy) and update ely prompt in place, then save.
  await app.press("id:workflow-role-remove-3");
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
  await app.waitFor("id:workflow-role-name-5");
  await app.type("id:workflow-role-name-5", "tester");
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
  await app.waitFor("id:workflow-role-agent-5");

  // Open Worker role's agent picker: Claude Code and Codex appear; main-only `pi` and disabled `Antigravity` do not.
  await app.press("id:workflow-role-agent-5");
  await app.waitFor("id:workflow-role-agent-5:menu");
  expect(app.shows("id:workflow-role-agent-5:menu >> text:Claude Code")).toBe(true);
  expect(app.shows("id:workflow-role-agent-5:menu >> text:Codex")).toBe(true);
  expect(app.shows("id:workflow-role-agent-5:menu >> text:Antigravity")).toBe(false);
  expect(app.shows("id:workflow-role-agent-5:menu >> text:pi")).toBe(false);
  await app.press("id:workflow-role-agent-5:menu >> text:Claude Code");

  // Pick claude-sonnet-4-6 on main role, then externally disable it while editor stays open.
  await app.press("id:workflow-role-model-main");
  await app.waitFor("id:workflow-role-model-main:menu");
  await app.press("id:workflow-role-model-main:menu >> text:claude-sonnet-4-6");

  await app.type("id:workflow-name", "model-check");
  await app.type("id:workflow-role-name-5", "reviewer");
  await app.press("id:fixture-external-disable-sonnet");

  // Attempting to Save refreshes agents and rejects the now-disabled model.
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-form-error");
  expect(app.shows("id:workflow-item-model-check")).toBe(false);

  // Re-opening Model picker no longer lists claude-sonnet-4-6; choosing Default lets Save succeed.
  await app.press("id:workflow-role-model-main");
  await app.waitFor("id:workflow-role-model-main:menu");
  expect(app.shows("id:workflow-role-model-main:menu >> text:claude-opus-4-6")).toBe(true);
  expect(app.shows("id:workflow-role-model-main:menu >> text:claude-sonnet-4-6")).toBe(false);
  await app.press("id:workflow-role-model-main:menu >> text:Default");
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

test("typing main into a Worker role keeps it editable and reports duplicate role name", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.type("id:workflow-name", "dup-role");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-name-5");
  await app.type("id:workflow-role-name-5", "main");
  await app.press("id:workflow-save");
  await app.waitFor("id:workflow-form-error");

  await app.clear("id:workflow-role-name-5");
  await app.type("id:workflow-role-name-5", "reviewer");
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
  await app.waitFor("id:workflow-role-remove-5");

  const row = app.layout("id:workflow-role-5")!;
  const level = app.layout("id:workflow-role-level-5")!;
  const remove = app.layout("id:workflow-role-remove-5")!;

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
  expect(app.shows("text:Claude Code")).toBe(true);
  expect(app.shows("text:Codex")).toBe(true);
});

test("320 pt phone WorkflowsPage fits selector pills and editable role rows cleanly without overlap", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", { width: 320, height: 640, platform: "ios" });
  await app.waitFor("id:workflow-editor");

  for (const id of ["workflow-item-ely", "workflows-new", "workflow-name", "workflow-duplicate", "workflow-role-name-main"]) {
    const rect = app.layout(`id:${id}`)!;
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
  }

  // Selector pill and New workflow button must not overlap on 320 pt viewport.
  const elyPill = app.layout("id:workflow-item-ely")!;
  const newBtn = app.layout("id:workflows-new")!;
  const noOverlap =
    elyPill.x + elyPill.width <= newBtn.x ||
    newBtn.x + newBtn.width <= elyPill.x ||
    elyPill.y + elyPill.height <= newBtn.y ||
    newBtn.y + newBtn.height <= elyPill.y;
  expect(noOverlap).toBe(true);

  // Built-in ely shows Built-in / Default once in the selector strip, never duplicated in the read-only header.
  expect(app.count("text:Built-in")).toBe(1);
  expect(app.count("text:Default")).toBe(1);

  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-remove-5");

  for (const id of [
    "workflow-name",
    "workflow-save",
    "workflow-role-name-main",
    "workflow-role-name-5",
    "workflow-role-level-5",
    "workflow-role-agent-5",
    "workflow-role-model-5",
    "workflow-role-remove-5",
    "workflow-prompt",
  ]) {
    const rect = app.layout(`id:${id}`)!;
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
  }
});

test("64-char workflow name truncates inside pill on 390 pt phone without clipping or overlapping New workflow", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", { width: 390, height: 844, platform: "ios" });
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

test("clicking an empty Worker agent picker refreshes agents live, and reserved manual model '-' is excluded from workflow picker", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");

  // Disable Worker agents so only main-only `pi` (with manual model "-" and "pi-1") remains enabled.
  await app.press("id:fixture-only-main");
  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflow-role-add");
  await app.waitFor("id:workflow-role-agent-5");
  await app.waitFor("text:No Worker agents");

  // Select `pi` on main role; its Model menu lists Default and pi-1, never a duplicate/colliding "-" entry.
  await app.press("id:workflow-role-agent-main");
  await app.waitFor("id:workflow-role-agent-main:menu");
  await app.press("id:workflow-role-agent-main:menu >> text:pi");
  await app.press("id:workflow-role-model-main");
  await app.waitFor("id:workflow-role-model-main:menu");
  expect(app.shows("id:workflow-role-model-main:menu >> text:Default")).toBe(true);
  expect(app.shows("id:workflow-role-model-main:menu >> text:pi-1")).toBe(true);
  expect(app.shows("id:workflow-role-model-main:menu >> text:-")).toBe(false);
  await app.keyboard.press("escape");

  // Another client enables Codex (Worker-capable); clicking the empty Worker agent cell refreshes agents and unlocks Codex.
  await app.press("id:fixture-enable-worker");
  await app.press("id:workflow-role-agent-5");
  await app.waitUntil(() => !app.shows("text:No Worker agents"));
  await app.press("id:workflow-role-agent-5");
  await app.waitFor("id:workflow-role-agent-5:menu");
  expect(app.shows("id:workflow-role-agent-5:menu >> text:Codex")).toBe(true);
});
