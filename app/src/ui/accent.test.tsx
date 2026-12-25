import { expect, open, test, type App, type LayoutTreeNode } from "nsh/test";

const VIEW = { width: 1200, height: 800, platform: "windows" } as const;
const ACCENT = "#cc4a14ff";

/** The testIDs of the buttons on screen that are filled with the accent. */
function accentKeys(app: App): string[] {
  const ids = new Set<string>();
  const walk = (n: LayoutTreeNode) => {
    if (n.testID && !n.hidden) ids.add(n.testID);
    n.children.forEach(walk);
  };
  app.layoutTree().forEach(walk);
  return [...ids].flatMap((id) => {
    const count = app.count(`id:${id}`);
    return Array.from({ length: count }, (_, n) => (count > 1 ? `id:${id} >> nth=${n}` : `id:${id}`))
      .filter((sel) => app.viewStyle(sel)?.backgroundColor === ACCENT && app.accessibility(sel)?.role === "button")
      .map(() => id);
  });
}

test("A104: the sidebar has no accent key, New session included, nor a phone's empty list its New session", async () => {
  const app = await open("../tree/SessionTree.fixture.tsx", { ...VIEW, storage: { scenario: "single" } });
  await app.waitFor("id:new-session");
  expect(accentKeys(app)).toEqual([]);

  const phone = await open("../tree/SessionTree.fixture.tsx", { width: 390, height: 844, platform: "ios", storage: { scenario: "single" } });
  await phone.host.send("grid", []);
  await phone.waitFor("id:mobile-empty-new");
  expect([phone.shows("id:new-session"), accentKeys(phone)]).toEqual([true, []]);
});

test("A104: on a settings page adding is a secondary key and only the open form's submit takes the accent; a Save that cannot be pressed is neutral gray", async () => {
  const workflows = await open("../settings/WorkflowsPage.fixture.tsx", VIEW);
  await workflows.waitFor("id:workflow-save");
  expect([workflows.enabled("id:workflows-new"), workflows.enabled("id:workflow-save"), accentKeys(workflows)]).toEqual([true, false, []]);
  expect(workflows.spanStyle("id:workflow-save >> text:Save").color).toBe(workflows.spanStyle("text:Built-in").color);
  expect(workflows.viewStyle("id:workflow-save")!.effectiveOpacity).toBe(1);
  await workflows.type("id:workflow-prompt", "x");
  await workflows.waitUntil(() => workflows.enabled("id:workflow-save"));
  expect(accentKeys(workflows)).toEqual(["workflow-save"]);

  const mcp = await open("../settings/McpPage.fixture.tsx", VIEW);
  await mcp.waitFor("id:mcp-row:github");
  expect(accentKeys(mcp)).toEqual([]);
  await mcp.press("id:mcp-new");
  await mcp.waitFor("id:mcp-editor");
  expect(accentKeys(mcp)).toEqual(["mcp-save"]);

  const agents = await open("../settings/AgentsPage.fixture.tsx", VIEW);
  await agents.waitFor("id:agent-row-claude");
  expect(accentKeys(agents)).toEqual([]);
  await agents.press("id:agents-custom-toggle");
  await agents.waitFor("id:agents-custom-form");
  expect(accentKeys(agents)).toEqual(["custom-agent-submit"]);

  const general = await open("../settings/Settings.fixture.tsx", VIEW);
  await general.press("id:settings-tab-general");
  await general.waitFor("id:settings-update-download");
  expect(accentKeys(general)).toEqual(["settings-update-download"]);
});

test("A104: with a new automation's editor and a row's both open, one Save takes the accent", async () => {
  const app = await open("../automations/view.fixture.tsx", VIEW);
  await app.host.send("weekly");
  await app.press("id:automation-row:w");
  await app.waitFor("id:automation-editor");
  expect(accentKeys(app)).toEqual(["automation-save"]);
  await app.press("id:automations-new");
  await app.waitUntil(() => app.count("id:automation-editor") === 2);
  expect(accentKeys(app)).toEqual(["automation-save"]);
});

test("A104: beside the composer's Send nothing else takes the accent: not a queued message's Save, Continue, the git keys or the follow-up's Ask", async () => {
  const queue = await open("../composer/Queue.fixture.tsx", VIEW);
  await queue.type("id:composer-input", "next");
  await queue.press("id:queue-edit:q1");
  await queue.waitFor("id:queue-save:q1");
  expect([queue.enabled("id:queue-save:q1"), accentKeys(queue)]).toEqual([true, ["composer-send"]]);

  const flow = await open("../flow/Flow.fixture.tsx", { ...VIEW, storage: { scenario: "failed" } });
  await flow.waitFor("id:continue");
  expect(accentKeys(flow)).toEqual([]);

  const git = await open("../panel/GitBar.fixture.tsx", VIEW);
  await git.waitFor("id:git-message");
  await git.type("id:git-message", "Fix login");
  expect([git.enabled("id:git-commit"), accentKeys(git)]).toEqual([true, []]);

  const followup = await open("../panel/FollowupPanel.fixture.tsx", VIEW);
  await followup.press("id:panel-toggle");
  await followup.type("id:followup-input", "Why?");
  expect([followup.enabled("id:followup-ask"), accentKeys(followup)]).toEqual([true, []]);
});

test("A104: an approval has no accent key; beside it the input card keeps the one it has", async () => {
  const app = await open("../composer/Approval.fixture.tsx", VIEW);
  await app.host.send("ask");
  await app.waitFor("id:approval");
  expect(accentKeys(app)).toEqual([]);
  await app.type("id:composer-input", "go on");
  expect(accentKeys(app)).toEqual(["composer-send"]);
});
