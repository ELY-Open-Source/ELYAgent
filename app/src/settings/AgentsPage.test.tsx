import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 820, platform: "windows" } as const;

test("Acceptance 8: lists all 10 installed agents with versions, and disabling an agent or model removes it from the composer picker", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:settings-agents");
  await app.waitFor("id:agent-row-claude");
  expect(app.spanStyle("id:agent-version-claude >> text:2.1.114").lineHeight).toBe(16);

  // All 10 built-in agents and their detected versions appear in the Agents page.
  const expected: Array<[string, string]> = [
    ["claude", "2.1.114"],
    ["codex", "0.118.0"],
    ["agy", "1.5.27"],
    ["opencode", "2.5.1"],
    ["pi", "0.4.2"],
    ["omp", "0.9.0"],
    ["devin", "1.2.0"],
    ["grok", "0.3.1"],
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
  await app.press("role:checkbox[Codex]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("codex"));
  expect(app.accessibility("id:composer-choices")!.label).toBe("claude:claude-opus-4-6,claude:claude-sonnet-4-6");

  // Open Claude's models, load ACP catalog, disable Sonnet, and verify it disappears from the picker.
  await app.press("id:agent-models-btn-claude");
  await app.waitFor("id:agent-models-claude");
  await app.press("id:agent-load-models-claude");
  await app.waitFor("role:checkbox[Claude Sonnet 4.6]");
  await app.press("role:checkbox[Claude Sonnet 4.6]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("claude-sonnet-4-6"));
  expect(app.accessibility("id:composer-choices")!.label).toBe("claude:claude-opus-4-6");

  // Adding a manual model ID enables it and adds it to the composer picker.
  await app.type("id:agent-manual-model-claude", "claude-custom-1");
  await app.press("id:agent-add-model-claude");
  await app.waitUntil(() => app.accessibility("id:composer-choices")!.label!.includes("claude:claude-custom-1"));

  // Open Composer's agent picker and verify only enabled agent & models are listed.
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  expect(app.shows("text:claude-opus-4-6")).toBe(true);
  expect(app.shows("text:claude-custom-1")).toBe(true);
  expect(app.shows("text:gpt-5.4")).toBe(false);
  expect(app.shows("text:claude-sonnet-4-6")).toBe(false);
});

test("custom ACP agent triggers auto self-check, unlocks after check passes, and can be removed; needs_login surfaces inline", async () => {
  const app = await open("./AgentsPage.fixture.tsx", VIEW);
  await app.waitFor("id:agent-row-pi");

  // Enable pi and load its catalog: needs_login surfaces both localized hint and verbatim Core message.
  await app.press("role:checkbox[pi]");
  await app.waitFor("id:agent-models-btn-pi");
  await app.press("id:agent-models-btn-pi");
  await app.press("id:agent-load-models-pi");
  await app.waitFor("text:Sign in via the agent CLI first: Authentication required");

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
  // Wait for background self-check poll to finish and mark it worker-capable.
  await app.waitFor("id:agent-fit-my-acp");
  expect(app.accessibility("role:checkbox[My ACP]")!.disabled).toBe(false);

  // Enable custom agent and verify it appears in composer choices; then remove it.
  await app.press("role:checkbox[My ACP]");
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
  await app.waitFor("id:agent-fit-retry-acp");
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
  await app.press("role:checkbox[Claude Code]");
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

  await app.press("role:checkbox[Claude Code]");
  await app.waitUntil(() => !app.accessibility("id:composer-choices")!.label!.includes("claude"));
  await app.press("id:release-list");
  expect(app.accessibility("id:composer-choices")!.label).toBe("codex:gpt-5.4");

  // Direction 2 + Rescan unlock: Hold Settings Rescan, toggle Codex while in-flight, release old Rescan -> Rescan unlocks & Composer stays updated.
  await app.press("id:toggle-hold-list");
  await app.press("id:agents-refresh");
  await app.press("id:toggle-hold-list");

  await app.press("role:checkbox[Codex]");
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

  await app.waitFor("id:agent-fit-reuse-acp");
  expect(Number(app.accessibility("id:poll-errors")!.label)).toBeGreaterThanOrEqual(1);
  expect(app.shows("id:agents-error")).toBe(false);

  // Enable Reuse One, load its catalog (m-reuse --v1), then start a held catalog load and remove Reuse One while it's in-flight.
  await app.press("role:checkbox[Reuse One]");
  await app.waitFor("id:agent-models-btn-reuse-acp");
  await app.press("id:agent-models-btn-reuse-acp");
  await app.press("id:agent-load-models-reuse-acp");
  await app.waitFor("text:MODEL (REUSE --V1)");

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
  await app.waitFor("id:agent-fit-reuse-acp");

  await app.press("id:release-catalog");
  await app.press("role:checkbox[Reuse Two]");
  await app.waitFor("id:agent-models-btn-reuse-acp");
  await app.press("id:agent-models-btn-reuse-acp");
  expect(app.shows("text:MODEL (REUSE --V1)")).toBe(false);

  // Catalog loading is NOT stuck from the pre-remove in-flight load: Load models fetches v2 cleanly.
  await app.press("id:agent-load-models-reuse-acp");
  await app.waitFor("text:MODEL (REUSE --V2)");
});
