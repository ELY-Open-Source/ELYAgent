import { expect, open, test, type App } from "nsh/test";

const VIEW = { width: 1024, height: 900, platform: "macos", locale: "en-US" } as const;
const TEXT = 'say "x" -- it\'s {"a":"b"}';
/** What each word typed into an input of more than one line becomes when the system replaces some. */
const MORE = `${TEXT} wait... omw `;
const COLOR = { id: "color", kind: "single", text: "Which color?", options: [{ value: "r", label: "Red" }], custom: true, required: true };

/** Every kind of input the app has: its fixture, its name, how it is shown and whether it holds more than one line. */
const INPUTS: [string, string, string, string | undefined, (app: App) => Promise<unknown>, boolean][] = [
  ["the message", "../composer/Composer.fixture.tsx", "composer-input", "existing", async () => {}, true],
  ["an answer in the user's own words", "../composer/Approval.fixture.tsx", "question-text:color", undefined, async (app) => {
    await app.host.send("asks", [{ id: "f", request: { tool: { id: "t", title: "Set up", kind: "other" }, options: [{ id: "decline", name: "Decline", kind: "reject_once" }], questions: [COLOR] } }]);
    await app.waitUntil(() => app.count("id:question-own:color") > 0 && app.enabled("id:question-own:color"));
    await app.press("id:question-own:color");
  }, true],
  ["a queued message", "../composer/Queue.fixture.tsx", "queue-input:q3", "running", async (app) => (await app.waitFor("id:queue"), app.press("id:queue-edit:q3")), true],
  ["a follow-up", "../panel/FollowupPanel.fixture.tsx", "followup-input", undefined, async (app) => (await app.waitFor("id:panel-toggle"), app.press("id:panel-toggle")), true],
  ["an MCP server's JSON", "../settings/McpPage.fixture.tsx", "mcp-json", undefined, async (app) => (await app.waitUntil(() => app.count("id:mcp-new") > 0 && app.enabled("id:mcp-new")), app.press("id:mcp-new")), true],
  ["an agent's command", "../settings/AgentsPage.fixture.tsx", "custom-agent-command", undefined, async (app) => (await app.waitFor("id:agents-custom-toggle"), app.press("id:agents-custom-toggle")), false],
  ["a session's name", "../tree/SessionTree.fixture.tsx", "rename:local:pinme", "inbox", async (app) => {
    await app.waitFor("id:session:local:pinme");
    await app.rightClick("id:session:local:pinme");
    await app.chooseMenuItem("Rename");
  }, false],
];

// Only a real window changes what is typed: run this with `--target macos` too.
for (const [what, fixture, id, scenario, show, more] of INPUTS) {
  test(`B764: ${what} keeps the quotes, dashes and words that were typed`, async () => {
    const app = await open(fixture, { ...VIEW, ...(scenario ? { storage: { scenario } } : {}) });
    await show(app);
    await app.waitFor(`id:${id}`);
    await app.clear(`id:${id}`);
    // A word is replaced once it ends; in an input of one line NSH leaves the system's text replacement on.
    const text = more ? MORE : `${TEXT} `;
    await app.type(`id:${id}`, text);
    await app.wait(700);
    expect(app.value(`id:${id}`)).toBe(text);
  }, 60_000);
}
