import { expect, open, test } from "nsh/test";
import { openSetup } from "../composer/openSetup";
import { Core, local } from "../net/core";
import { formatVersion } from "../settings/agents";
import { assertIsolatedCore } from "./guard";

const BUILTIN_IDS = ["claude", "codex", "agy", "opencode", "pi", "omp", "devin", "grok", "droid", "kimi"] as const;

test("acceptance 8: Settings Agents page lists all 10 real installed CLIs with versions, and disabling agent/model removes them from composer and workflow editor", async () => {
  await assertIsolatedCore();
  const core = new Core(local);
  core.run();

  // Pre-seed two enabled real agents with deterministic manual models before opening the app.
  const deadline = Date.now() + 15000;
  while (core.state() !== "open" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(core.state()).toBe("open");
  const listed = await core.call("agents.list", {});
  const byId = new Map(listed.agents.map((a) => [a.decl.id, a]));
  await core.call("agents.update", { op: "enable", id: "claude", on: true });
  await core.call("agents.update", { op: "enable", id: "codex", on: true });
  await core.call("agents.update", { op: "add_model", agent: "claude", model: "acc8-keep" });
  await core.call("agents.update", { op: "add_model", agent: "claude", model: "acc8-drop" });
  await core.call("agents.update", { op: "add_model", agent: "codex", model: "acc8-codex" });

  const app = await open("../App.tsx", { width: 1200, height: 800, platform: "windows", network: "live" });
  await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });
  await app.waitUntil(() => !app.accessibility("id:composer-setup")!.disabled, { timeout: 15000 });

  // Confirm both enabled agents and both claude models show in Composer picker before disabling.
  await openSetup(app);
  await app.waitUntil(() => !app.accessibility("id:composer-agent")!.disabled, { timeout: 15000 });
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.waitUntil(() => app.shows("id:composer-agent:menu >> text:acc8-drop") && app.shows("id:composer-agent:menu >> text:acc8-codex"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));

  // Open Settings -> Agents and assert every built-in CLI's exact real detected version renders on screen.
  await app.press("id:open-settings");
  await app.waitFor("id:settings-tab-agents");
  await app.press("id:settings-tab-agents");
  await app.waitFor("id:agent-row-claude", { timeout: 15000 });

  const versions: Record<string, string> = {};
  for (const id of BUILTIN_IDS) {
    const info = byId.get(id);
    expect(info?.found?.version && "Ok" in info.found.version).toBe(true);
    const ver = info!.found!.version && "Ok" in info!.found!.version ? info!.found!.version.Ok : "";
    expect(ver.length).toBeGreaterThan(0);
    await app.waitFor(`id:agent-row-${id}`, { timeout: 10000 });
    expect(app.shows(`id:agent-row-${id} >> text:${formatVersion(info!).text}`)).toBe(true);
    versions[id] = ver;
  }
  console.log(`acceptance-8-ui-versions:${JSON.stringify(versions)}`);

  // Disable model acc8-drop on claude and disable codex completely via Settings -> Agents UI.
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-model-claude-acc8-drop", { timeout: 10000 });
  await app.press("id:agent-model-claude-acc8-drop");
  await app.waitUntil(() => app.accessibility("id:agent-model-claude-acc8-drop")!.checked === "false", { timeout: 10000 });
  await app.press("id:agent-enable-codex");
  await app.waitUntil(() => app.accessibility("id:agent-enable-codex")!.checked === "false", { timeout: 10000 });

  // Verify Workflows editor hides disabled codex and disabled model acc8-drop.
  await app.press("id:settings-tab-workflows");
  await app.waitFor("id:workflows-new", { timeout: 15000 });
  await app.waitUntil(() => !app.accessibility("id:workflows-new")!.disabled, { timeout: 15000 });
  await app.press("id:workflows-new");
  await app.waitFor("id:workflow-role-add", { timeout: 10000 });
  await app.press("id:workflow-role-add");
  await app.waitUntil(() => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].some((k) => app.shows(`id:workflow-role-agent-${k}`)), { timeout: 10000 });
  const role = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].find((k) => app.shows(`id:workflow-role-agent-${k}`))!;
  await app.press(`id:workflow-role-agent-${role}`);
  await app.waitFor(`id:workflow-role-agent-${role}:menu`);
  expect(app.shows(`id:workflow-role-agent-${role}:menu >> text:Claude Code`)).toBe(true);
  expect(app.shows(`id:workflow-role-agent-${role}:menu >> text:Codex`)).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(`id:workflow-role-agent-${role}:menu`));

  await app.press(`id:workflow-role-model-${role}`);
  await app.waitFor(`id:workflow-role-model-${role}:menu`);
  expect(app.shows(`id:workflow-role-model-${role}:menu >> text:acc8-keep`)).toBe(true);
  expect(app.shows(`id:workflow-role-model-${role}:menu >> text:acc8-drop`)).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(`id:workflow-role-model-${role}:menu`));

  // Close Settings and verify Composer picker also hides disabled codex and disabled model acc8-drop.
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu >> text:acc8-drop") && !app.shows("id:composer-agent:menu >> text:acc8-codex"), { timeout: 10000 });
  expect(app.shows("id:composer-agent:menu >> text:acc8-keep")).toBe(true);
  await app.keyboard.press("escape");

  core.close();
});

