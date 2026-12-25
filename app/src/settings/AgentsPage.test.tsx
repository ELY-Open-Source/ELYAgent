import { expect, open, test } from "nsh/test";
import { openSetup } from "../composer/openSetup";

const VIEW = { width: 1024, height: 820, platform: "windows" } as const;

test("Acceptance 8: lists all 10 installed agents with versions, and disabling an agent or model removes it from the composer picker", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-agents");
  await app.waitFor("id:agent-row-claude");
  expect(app.spanStyle("id:agent-version-claude >> text:2.1.114").lineHeight).toBe(16);

  // All 10 built-in agents and their detected versions appear in the Agents page.
  const expected: Array<[string, string]> = [
    ["claude", "2.1.114"],
    ["codex", "0.179.0"],
    ["agy", "1.5.27"],
    ["opencode", "2.5.1"],
    ["pi", "0.4.2"],
    ["omp", "0.9.0"],
    ["devin", "3000.17.16"],
    ["grok", "1.0.112"],
    ["droid", "0.7.4"],
    ["kimi", "1.0.5"],
  ];
  for (const [id, ver] of expected) {
    expect(app.shows(`id:agent-row-${id}`)).toBe(true);
    expect(app.shows(`text:${ver}`)).toBe(true);
  }

  // Initial enabled choices include claude models and codex.
  expect(app.accessibility("id:composer-choices")!.label).toBe("claude:claude-opus-4-6,claude:claude-sonnet-4-6,codex:gpt-5.4");

  // Disabling Codex removes it from the composer picker immediately.
  await app.press("role:switch[Codex]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("codex"));
  expect(app.accessibility("id:composer-choices")!.label).toBe("claude:claude-opus-4-6,claude:claude-sonnet-4-6");

  // Open Claude's models (showing count), load ACP catalog, disable Sonnet, and verify singular "1 model" & picker update.
  expect(app.accessibility("id:agent-models-btn-claude")!.label).toBe("2 models");
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-models-claude");
  await app.press("id:agent-load-models-claude");
  await app.waitFor("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]");
  await app.press("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("claude-sonnet-4-6"));
  expect(app.accessibility("id:agent-models-btn-claude")!.label).toBe("1 model");
  expect(app.accessibility("id:composer-choices")!.label).toBe("claude:claude-opus-4-6");

  // Adding a manual model ID enables it and adds it to the composer picker.
  await app.type("id:agent-manual-model-claude", "claude-custom-1");
  await app.press("id:agent-add-model-claude");
  await app.waitUntil(() => app.accessibility("id:composer-choices")!.label!.includes("claude:claude-custom-1"));

  // Open Composer's agent picker and verify only enabled agent & models are listed.
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:claude-opus-4-6")).toBe(true);
  expect(app.shows("text:claude-custom-1")).toBe(true);
  expect(app.shows("text:gpt-5.4")).toBe(false);
  expect(app.shows("text:claude-sonnet-4-6")).toBe(false);
});

test("a version shows as x.y.z; resting the pointer on it shows what the CLI printed, which a phone gives only to screen readers (A106, T189)", async () => {
  const raw = "devin 3000.17.16 (fd34b432f577)";
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-version-devin >> text:3000.17.16");
  expect(app.accessibility("id:agent-version-devin")!.label).toBe(raw);
  expect(app.shows(`text:${raw}`)).toBe(false);
  await app.hover("id:agent-version-devin");
  await app.waitFor(`text:${raw}`);

  const phone = await open("./AgentsPage.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await phone.waitFor("id:agent-version-devin >> text:3000.17.16");
  expect(phone.accessibility("id:agent-version-devin")!.label).toBe(raw);
  expect(phone.shows(`text:${raw}`)).toBe(false);
});

test("custom ACP agent triggers auto self-check, unlocks after check passes, and can be removed; needs_login surfaces inline", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-pi");

  // A disabled agent that asked for a login already shows its sign-in methods on its row, and a failed sign-in shows there too.
  expect(app.shows("id:agent-login-pi-ely-login")).toBe(true);
  await app.press("id:agent-login-pi-ely-login");
  await app.waitFor("text:Sign in to this agent first: Login cancelled");
  expect(app.shows("id:agent-login-error-pi")).toBe(true);

  // While one method signs in, only that key says so; every sign-in key is off until it ends.
  await app.press("id:toggle-hold-catalog");
  await app.press("id:agent-login-pi-ely-sso");
  await app.waitUntil(() => app.accessibility("id:agent-login-pi-ely-sso")?.label === "Signing in");
  expect(app.accessibility("id:agent-login-pi-ely-login")!.label).toBe("Sign in: Log in");
  expect(app.enabled("id:agent-login-pi-ely-login")).toBe(false);
  await app.press("id:toggle-hold-catalog");
  await app.press("id:release-catalog");
  await app.waitUntil(() => app.accessibility("id:agent-login-pi-ely-sso")?.label === "Sign in: SSO");
  expect(app.enabled("id:agent-login-pi-ely-login")).toBe(true);

  // Enable pi and load its catalog: needs_login surfaces both localized hint and verbatim Core message.
  await app.press("role:switch[pi]");
  await app.waitFor("id:agent-models-btn-pi");
  await app.press("id:agent-models-btn-pi");
  await app.press("id:agent-load-models-pi");
  await app.waitFor("text:Sign in to this agent first: Authentication required");

  // The terminal method shows its command; the in-app method signs in and loads the catalog.
  expect(app.shows("text:PI_MODE='x y' pi acp login")).toBe(true);
  expect(app.shows("id:agent-login-terminal-pi-ely-terminal")).toBe(true);
  expect(app.shows("id:agent-login-terminal-pi-ely-bad-env")).toBe(false);
  await app.press("id:agent-login-pi-ely-login");
  await app.waitFor("role:switch[Pi One, pi-1]");
  expect(app.shows("text:Sign in to this agent first: Authentication required")).toBe(false);
  expect(app.shows("id:agent-login-pi-ely-login")).toBe(false);

  // Open Add Custom Agent form; invalid submission shows validation error.
  await app.press("id:agents-custom-toggle");
  await app.waitFor("id:agents-custom-form");
  await app.press("id:custom-agent-submit");
  await app.waitFor("text:Invalid field value");

  // Fill valid custom ACP agent declaration and arm a transient checking-poll failure; polling recovers and clears the error.
  await app.type("id:custom-agent-id", "my-acp");
  await app.type("id:custom-agent-name", "My ACP");
  await app.type("id:custom-agent-detect", "my-acp");
  await app.type("id:custom-agent-command", "my-acp --stdio");
  await app.type("id:custom-agent-worker-mode", "read-only");
  await app.press("id:custom-agent-submit");

  await app.waitFor("id:agent-row-my-acp");
  // Wait for background self-check poll to finish and unlock the switch.
  await app.waitUntil(() => app.accessibility("role:switch[My ACP]")?.disabled === false);

  // Enable custom agent and verify it appears in composer choices; then remove it.
  await app.press("role:switch[My ACP]");
  await app.waitUntil(() => app.accessibility("id:composer-choices")!.label!.includes("my-acp"));
  await app.press("id:agent-remove-my-acp");
  await app.waitUntil(() => !app.shows("id:agent-row-my-acp"));
  expect(app.accessibility("id:composer-choices")!.label!.includes("my-acp")).toBe(false);

  // Add a second custom agent with a transient mid-check poll failure armed: polling must survive it and finish.
  await app.press("id:agents-custom-toggle");
  await app.type("id:custom-agent-id", "retry-acp");
  await app.type("id:custom-agent-name", "Retry ACP");
  await app.type("id:custom-agent-detect", "retry-acp");
  await app.type("id:custom-agent-command", "retry-acp --stdio");
  await app.press("id:arm-fail-poll");
  await app.press("id:custom-agent-submit");
  await app.waitUntil(() => app.accessibility("role:switch[Retry ACP]")?.disabled === false);
  expect(app.accessibility("id:poll-errors")!.label).toBe("1");
  expect(app.shows("id:agents-error")).toBe(false);
});

test("stale catalog response resolving after disabling an agent does not re-enable it or clobber Composer choices", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-load-models-claude");
  await app.press("id:toggle-hold-catalog");
  await app.press("id:agent-load-models-claude");
  await app.press("id:toggle-hold-catalog");

  // Disable Claude while its catalog request is still in-flight with an enabled snapshot.
  await app.press("role:switch[Claude Code]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("claude"));

  // Release the stale catalog reply: Claude must stay disabled and absent from Composer choices.
  await app.press("id:release-catalog");
  expect(app.accessibility("id:composer-choices")!.label).toBe("codex:gpt-5.4");
  expect(app.shows("id:agent-models-btn-claude")).toBe(false);
});

test("shared agentsSeq blocks stale App refresh and stale settings Rescan, and Rescan unlocks after concurrent toggle", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  // Direction 1: Hold App's agents.list, disable Claude in Settings, then release App's old reply -> Claude stays disabled.
  await app.press("id:toggle-hold-list");
  await app.press("id:app-refresh");
  await app.press("id:toggle-hold-list");

  await app.press("role:switch[Claude Code]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("claude"));
  await app.press("id:release-list");
  expect(app.accessibility("id:composer-choices")!.label).toBe("codex:gpt-5.4");

  // Direction 2 + Rescan unlock: Hold Settings Rescan, toggle Codex while in-flight, release old Rescan -> Rescan unlocks & Composer stays updated.
  await app.press("id:toggle-hold-list");
  await app.press("id:agents-refresh");
  await app.press("id:toggle-hold-list");

  await app.press("role:switch[Codex]");
  await app.waitUntil(() => (app.accessibility("id:composer-choices")!.label ?? "") === "");
  await app.press("id:release-list");
  expect(app.accessibility("id:composer-choices")!.label ?? "").toBe("");
  expect(app.accessibility("id:agents-refresh")!.disabled).toBe(false);
});

test("first fetch failure right after adding custom agent still retries, and removing+re-adding same ID clears cached/in-flight catalog", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  // Arm failure for the immediate post-add agents.list before row ever appears: retry poll must still discover & finish check.
  await app.press("id:agents-custom-toggle");
  await app.type("id:custom-agent-id", "reuse-acp");
  await app.type("id:custom-agent-name", "Reuse One");
  await app.type("id:custom-agent-detect", "reuse-acp");
  await app.type("id:custom-agent-command", "reuse --v1");
  await app.press("id:arm-fail-any");
  await app.press("id:custom-agent-submit");

  await app.waitUntil(() => app.accessibility("role:switch[Reuse One]")?.disabled === false);
  expect(Number(app.accessibility("id:poll-errors")!.label)).toBeGreaterThanOrEqual(1);
  expect(app.shows("id:agents-error")).toBe(false);

  // Enable Reuse One, load its catalog (m-reuse --v1), then start a held catalog load and remove Reuse One while it's in-flight.
  await app.press("role:switch[Reuse One]");
  await app.waitFor("id:agent-models-btn-reuse-acp");
  await app.press("id:agent-models-btn-reuse-acp");
  await app.press("id:agent-load-models-reuse-acp");
  await app.waitFor("text:Model (reuse --v1)");

  await app.press("id:toggle-hold-catalog");
  await app.press("id:agent-load-models-reuse-acp");
  await app.press("id:toggle-hold-catalog");
  await app.press("id:agent-remove-reuse-acp");
  await app.waitUntil(() => !app.shows("id:agent-row-reuse-acp"));

  // Re-add same ID with a new command (reuse --v2), release old in-flight catalog, enable & expand -> old v1 model must NOT appear and loading works.
  await app.press("id:agents-custom-toggle");
  await app.type("id:custom-agent-id", "reuse-acp");
  await app.type("id:custom-agent-name", "Reuse Two");
  await app.type("id:custom-agent-detect", "reuse-acp");
  await app.type("id:custom-agent-command", "reuse --v2");
  await app.press("id:custom-agent-submit");
  await app.waitUntil(() => app.accessibility("role:switch[Reuse Two]")?.disabled === false);

  await app.press("id:release-catalog");
  await app.press("role:switch[Reuse Two]");
  await app.waitFor("id:agent-models-btn-reuse-acp");
  await app.press("id:agent-models-btn-reuse-acp");
  expect(app.shows("text:Model (reuse --v1)")).toBe(false);

  // Catalog loading is NOT stuck from the pre-remove in-flight load: Load models fetches v2 cleanly.
  await app.press("id:agent-load-models-reuse-acp");
  await app.waitFor("text:Model (reuse --v2)");
});

test("320 pt phone stacks long machine picker below header title and keeps an agent row's metadata readable (A89)", async () => {
  const app = await open("./AgentsPage.fixture.tsx", { width: 320, height: 640, platform: "ios" });
  await app.waitFor("id:agent-row-claude");

  await app.press("id:toggle-long-machine");
  await app.waitFor("id:settings-page-back");

  const title = app.layout("id:settings-page-title")!;
  const machine = app.layout("id:settings-machine-select")!;
  expect(title.width).toBeGreaterThanOrEqual(80);
  expect(title.x + title.width).toBeLessThanOrEqual(320);
  expect(machine.y).toBeGreaterThanOrEqual(title.y + title.height);
  expect(machine.x + machine.width).toBeLessThanOrEqual(320);

  for (const id of ["agent-name-claude"]) {
    const rect = app.layout(`id:${id}`)!;
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
  }
});

test("manual model submit disables input while busy and preserves sequential Enter submissions without losing input", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-manual-model-claude");

  await app.press("id:toggle-hold-list");
  await app.type("id:agent-manual-model-claude", "model-a");
  await app.submit("id:agent-manual-model-claude");
  await app.press("id:toggle-hold-list");

  expect(app.enabled("id:agent-manual-model-claude")).toBe(false);
  expect(app.enabled("id:agent-add-model-claude")).toBe(false);
  expect(app.value("id:agent-manual-model-claude")).toBe("model-a");

  await app.press("id:release-list");
  await app.waitUntil(() => app.enabled("id:agent-manual-model-claude") && app.value("id:agent-manual-model-claude") === "");
  expect(app.accessibility("id:composer-choices")!.label).toContain("claude:model-a");

  await app.type("id:agent-manual-model-claude", "model-b");
  await app.submit("id:agent-manual-model-claude");
  await app.waitUntil(() => app.accessibility("id:composer-choices")!.label!.includes("claude:model-b"));
  expect(app.accessibility("id:composer-choices")!.label).toContain("claude:model-a");
  expect(app.value("id:agent-manual-model-claude")).toBe("");
});

test("per-model ToggleSwitch stays mounted via keyed Each across agents refresh without remounting", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-load-models-claude");
  await app.press("id:agent-load-models-claude");
  await app.waitFor("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]");

  // Tab onto Sonnet's ToggleSwitch (machine -> rescan -> custom -> models-btn -> claude-enable -> load-models -> opus -> sonnet).
  for (let i = 0; i < 8; i++) await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.accessibility("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]")!.checked === "false");
  // Pressing Enter a second time without refocusing proves Sonnet's ToggleSwitch stayed mounted across the refresh.
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.accessibility("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]")!.checked === "true");
});

test("in-place CLI upgrade preserves manual Refresh models catalog under both arrival orders with background scan", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  // Order A (list first, catalog second): hold both list & catalog, upgrade 2.1.114 -> 3.0.0 and reopen seeded with v1.
  await app.press("id:toggle-hold-list");
  await app.press("id:toggle-hold-catalog");
  await app.press("id:upgrade-claude-v2");
  await app.waitFor("id:agent-models-btn-claude");
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-load-models-claude");
  // Seeded v1 catalog is visible immediately; clicking Refresh models starts v2 probe while v2 background scan is held.
  expect(app.shows("text:Claude Opus 4.6")).toBe(true);
  await app.press("id:agent-load-models-claude");

  // Release v2 list FIRST, then v2 catalog: v2 model must appear without needing a second click.
  await app.press("id:release-list");
  await app.waitFor("text:3.0.0");
  await app.press("id:release-catalog");
  await app.waitFor("text:Claude 3.0.0");
  expect(app.shows("text:Claude Opus 4.6")).toBe(false);

  // Order B (catalog first, list second): upgrade 3.0.0 -> 4.0.0 and reopen seeded with 3.0.0 while list & catalog are held.
  await app.press("id:upgrade-claude-v3");
  await app.waitFor("id:agent-models-btn-claude");
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-load-models-claude");
  expect(app.shows("text:Claude 3.0.0")).toBe(true);
  await app.press("id:agent-load-models-claude");

  // Release v3 catalog FIRST: 4.0.0 model shows immediately, and releasing v3 list afterwards must NOT wipe it.
  await app.press("id:release-catalog");
  await app.waitFor("text:Claude 4.0.0");
  await app.press("id:release-list");
  await app.waitFor("text:4.0.0");
  expect(app.shows("text:Claude 4.0.0")).toBe(true);
});

test("T59: a catalog error from a request started before an in-place CLI upgrade is not shown for the new version", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");
  await app.press("id:toggle-hold-list");
  await app.press("id:toggle-hold-catalog");
  await app.press("id:upgrade-claude-v2");
  await app.waitFor("id:agent-models-btn-claude");
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-load-models-claude");
  await app.press("id:agent-load-models-claude");
  await app.press("id:arm-fail-catalog");
  await app.press("id:release-list");
  await app.waitFor("text:3.0.0");
  // The held request belongs to the old version: it no longer blocks loading the new one.
  expect(app.accessibility("id:agent-load-models-claude")!.disabled).toBe(false);
  await app.press("id:release-catalog");
  await app.press("id:toggle-hold-catalog");
  await app.waitFor("id:agent-load-models-claude");
  expect(app.shows("id:agent-models-error-claude")).toBe(false);
});

test("T59: an add-model failure from before an in-place CLI upgrade is not shown for the new version", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-models-btn-claude");
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-manual-model-claude");
  await app.press("id:hold-update");
  await app.type("id:agent-manual-model-claude", "claude-late");
  await app.press("id:agent-add-model-claude");
  await app.press("id:bump-claude-live");
  await app.press("id:agents-refresh");
  await app.waitFor("text:3.0.0");
  await app.press("id:fail-release-update");
  await app.waitUntil(() => app.enabled("id:agent-manual-model-claude"));
  expect(app.shows("id:agent-models-error-claude")).toBe(false);
});

test("model drawer and custom form expand and collapse cleanly across normal and reduced motion", async () => {
  const app = await open("./AgentsPage.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:agent-models-btn-claude");
  app.clock!.pause();

  await app.press("id:agent-models-btn-claude");
  expect(app.shows("id:agent-models-claude")).toBe(true);
  await app.clock!.runFor(40);
  await app.press("id:agent-models-btn-claude");
  expect(app.shows("id:agent-models-claude")).toBe(false);
  await app.press("id:agent-models-btn-claude");
  await app.clock!.runFor(320);
  expect(app.shows("id:agent-models-claude")).toBe(true);
  expect(app.viewStyle("id:agent-models-claude")!.opacity).toBe(1);

  await app.press("id:agents-custom-toggle");
  expect(app.shows("id:agents-custom-form")).toBe(true);
  await app.clock!.runFor(320);
  await app.press("id:agents-custom-toggle");
  expect(app.shows("id:agents-custom-form")).toBe(false);

  const reduced = await open("./AgentsPage.fixture.tsx", { ...VIEW, reducedMotion: true, clock: {} });
  await reduced.waitFor("id:agent-models-btn-claude");
  reduced.clock!.pause();

  await reduced.press("id:agent-models-btn-claude");
  await reduced.clock!.runFor(180);
  expect(reduced.shows("id:agent-models-claude")).toBe(true);
  expect(reduced.viewStyle("id:agent-models-claude")!.opacity).toBe(1);
  // Closing fades out symmetrically over 150 ms instead of vanishing instantly at 30 ms.
  await reduced.press("id:agent-models-btn-claude");
  await reduced.clock!.runFor(30);
  expect(reduced.shows("id:agent-models-claude")).toBe(true);
  expect(reduced.shows("text:Claude Opus 4.6")).toBe(true);
  // Re-opening mid-close cancels unmount and returns cleanly to full opacity.
  await reduced.press("id:agent-models-btn-claude");
  await reduced.clock!.runFor(180);
  expect(reduced.shows("id:agent-models-claude")).toBe(true);
  expect(reduced.viewStyle("id:agent-models-claude")!.opacity).toBe(1);
  // Full reduced-motion close completes after 150 ms.
  await reduced.press("id:agent-models-btn-claude");
  await reduced.clock!.runFor(180);
  expect(reduced.shows("id:agent-models-claude")).toBe(false);

  // Custom agent form also fades symmetrically in and out over 150 ms under reduced motion.
  await reduced.press("id:agents-custom-toggle");
  await reduced.clock!.runFor(180);
  expect(reduced.shows("id:agents-custom-form")).toBe(true);
  expect(reduced.viewStyle("id:agents-custom-form")!.opacity).toBe(1);
  await reduced.press("id:agents-custom-toggle");
  await reduced.clock!.runFor(30);
  expect(reduced.shows("id:agents-custom-form")).toBe(true);
  await reduced.clock!.runFor(160);
  expect(reduced.shows("id:agents-custom-form")).toBe(false);
});

test("expanding Models auto-loads catalog without a manual click and Enable all activates disabled models in one press", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");

  // Expanding Claude's drawer auto-loads its ACP catalog immediately (no manual Load models click).
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]");

  // Disable both so Enable all appears; pressing Enable all turns them on, hides the button and lists the agents once, after the last (T208).
  await app.press("role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]");
  await app.waitFor("id:agent-enable-all-claude");
  await app.press("role:switch[Claude Opus 4.6, claude-opus-4-6]");
  await app.waitUntil(() => app.accessibility("id:composer-choices")!.label === "claude,codex:gpt-5.4");
  const reads = Number(app.accessibility("id:local-reads")!.label);
  await app.press("id:agent-enable-all-claude");
  await app.waitUntil(() => !app.shows("id:agent-enable-all-claude"));
  expect(Number(app.accessibility("id:local-reads")!.label)).toBe(reads + 1);
  expect(app.accessibility("id:composer-choices")!.label).toContain("claude:claude-sonnet-4-6");
});

test("B753: Enable all enables every model and lists the agents once though the page is opened again, or shows another machine and maybe this one again, midway; one refused stops it there and the agents are listed once too. A page showing this machine by then has the list as it now is, and the other machine's shows nothing of it", async () => {
  const models = ["role:switch[Claude Opus 4.6, claude-opus-4-6]", "role:switch[Claude Sonnet 4.6, claude-sonnet-4-6]"];
  for (const leave of ["no", "page", "back", "machine"] as const) {
    for (const refused of [false, true]) {
      const app = await open("./AgentsPage.fixture.tsx", VIEW);
      const label = (id: string) => app.accessibility(`id:${id}`)!.label ?? "";
      const reads = () => Number(label("local-reads"));
      const updates = () => label("restricted").split("|").filter((c) => c === "agents.update").length;
      const switches = () => models.map((m) => app.accessibility(m)?.checked);
      const show = async (index: number) => {
        await app.press("id:settings-machine-select");
        await app.waitFor("id:settings-machine-select:menu");
        await app.press(`id:settings-machine-select:item:${index}`);
      };
      await app.waitFor("id:agent-row-claude");
      await app.press("id:agent-models-btn-claude");
      await app.press(models[1]);
      await app.waitFor("id:agent-enable-all-claude");
      await app.press(models[0]);
      await app.waitUntil(() => label("composer-choices") === "claude,codex:gpt-5.4");
      const [sent, listed] = [updates(), reads()];
      await app.press("id:hold-update");
      await app.press("id:agent-enable-all-claude");
      if (leave === "page") await app.press("id:reopen-page");
      if (leave === "back" || leave === "machine") {
        await app.press("id:toggle-mac-online");
        await show(1);
        await app.waitFor("text:2.1.120");
      }
      if (leave === "back") await show(0);
      if (leave === "page" || leave === "back") {
        // The new page's own list comes before the changes are done.
        await app.waitUntil(() => reads() === listed + 1);
        await app.press("id:agent-models-btn-claude");
        await app.waitFor(models[0]);
        expect(switches()).toEqual(["false", "false"]);
      }
      const before = reads();
      await app.press(refused ? "id:fail-release-update" : "id:release-update");
      await app.waitUntil(() => reads() === before + 1);
      const on = String(!refused);
      if (leave === "machine") expect([app.shows("text:2.1.120"), app.shows("id:agent-row-codex")]).toEqual([true, false]);
      else await app.waitUntil(() => switches().every((s) => s === on));
      await app.waitUntil(() => label("composer-choices") === (refused ? "claude,codex:gpt-5.4" : "claude:claude-opus-4-6,claude:claude-sonnet-4-6,codex:gpt-5.4"));
      expect([app.shows("id:agents-error"), app.shows("id:agent-models-error-claude")]).toEqual([false, refused && leave === "no"]);
      expect([updates() - sent, reads() - before]).toEqual([refused ? 1 : 2, 1]);
    }
  }
}, 60_000);

test("a catalog a probe from an earlier page brings later shows on this page (A103)", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-claude");
  await app.press("id:toggle-hold-catalog");
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("text:claude-opus-4-6");
  await app.host.send("late-catalog");
  await app.waitFor("text:Claude Opus 4.6");
  expect(app.shows("text:claude-opus-4-6")).toBe(false);
});

test("a phone lists the agents read-only: no add key, no switches; its models are read out with their ids (A89, A103, T163)", async () => {
  const app = await open("./AgentsPage.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await app.waitFor("id:agent-row-claude");
  expect(app.count("id:agents-custom-toggle")).toBe(0);
  expect(app.count("id:agent-enable-claude")).toBe(0);
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("text:Claude Opus 4.6");
  expect(JSON.stringify(app.accessibility("id:agent-models-claude"))).toContain("Claude Opus 4.6, claude-opus-4-6");
});

test("T208: a settings page other than Appearance does not build the palettes' swatches", async () => {
  const app = await open("./AgentsPage.fixture.tsx", { ...VIEW, modules: { "ely/app": { "AppThemes.swatches": null } } });
  await app.waitFor("id:agent-row-claude");
});
