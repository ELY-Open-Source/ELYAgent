import { expect, open, test, type App } from "nsh/test";
import { closeSetup, openSetup } from "../composer/openSetup";
import { Core, local } from "../net/core";
import { assertIsolatedCore } from "./guard";

/** Core saves to disk before it answers, which a busy machine's disk holds up for seconds. */
const SLOW = { timeout: 30_000 };
const input = "id:composer-input";
const press = async (app: App, what: string) => (await app.waitUntil(() => app.count(what) > 0 && app.enabled(what), SLOW), app.press(what));

/** The app on the test's own Core, about to begin a session of `agent` in the folder `project`, and a second look at that Core. */
async function begin(agent: string) {
  await assertIsolatedCore();
  const app = await open("../App.tsx", { width: 1200, height: 900, platform: "windows", network: "live" });
  await app.waitUntil(() => !app.shows("id:conn") && app.accessibility("id:new-dir")?.disabled === false, SLOW);
  await app.press("id:new-dir");
  await press(app, "id:new-dir:row:project");
  await press(app, "id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"), SLOW);
  await openSetup(app);
  await press(app, "id:composer-agent");
  await press(app, `id:composer-agent:menu >> text:${agent}`);
  await app.waitUntil(() => app.count("id:composer-agent:menu") === 0, SLOW);
  await closeSetup(app);
  const core = new Core(local);
  core.run();
  await app.waitUntil(() => core.state() === "open", SLOW);
  const session = async () => (await core.call("sessions.list", {})).sessions[0];
  return { app, core, session };
}

const send = async (app: App, text: string) => (await app.type(input, text), press(app, "id:composer-send"));

/** Picks the permission mode at `place` of its menu for the open session, and waits for Core to have it. */
async function permit(app: App, session: () => Promise<{ permission?: string }>, place: number, mode: string) {
  await app.waitUntil(() => app.enabled("id:composer-setup"), SLOW);
  await openSetup(app);
  await press(app, "id:composer-permission");
  await press(app, `id:composer-permission:item:${place}`);
  for (let i = 0; ((await session()).permission ?? "auto") !== mode; i++) {
    expect([mode, i < 100]).toEqual([mode, true]);
    await app.wait(100);
  }
  await app.waitUntil(() => app.enabled("id:composer-setup"), SLOW);
  await closeSetup(app);
}

const FORM = {
  mode: "form",
  message: "Set up the page",
  requestedSchema: {
    type: "object",
    properties: {
      color: { type: "string", title: "Color", description: "Which color?", oneOf: [{ const: "Red", title: "Red", description: "Warm" }, { const: "Blue", title: "Blue" }] },
      color_custom: { type: "string" },
      name: { type: "string", title: "Name", description: "Whose page?" },
      note: { type: "string", title: "Note", description: "Anything else?" },
      sizes: { type: "array", title: "Sizes", description: "Which sizes?", items: { anyOf: [{ const: "S", title: "Small" }, { const: "L", title: "Large" }] } },
    },
    required: ["color", "name"],
  },
};
const ASK = `\`form ${JSON.stringify(FORM)}\``;

test("an agent's questions, as Core passes them on, are answered, skipped and stopped, in Auto, Ask and Plan; the conversation keeps each with its answers", async () => {
  const { app, core, session } = await begin("Asker");
  const rows = () => app.texts().filter((x) => x === "Answered" || x === "Skipped");
  const over = async (n: number) => {
    await app.waitUntil(() => app.count("id:approval") === 0 && rows().length === n && app.count("id:composer-stop") === 0, SLOW);
  };

  // Auto: one of a single choice, words, two of a multiple choice, and one question left out.
  await send(app, ASK);
  await app.waitFor("id:question:color", SLOW);
  expect([app.shows("text:Set up the page"), app.shows("text:Warm"), app.enabled("id:question-submit")]).toEqual([true, true, false]);
  await press(app, "id:question-option:color:Red");
  await app.waitFor("id:question:name", SLOW);
  await app.wait(700);
  expect(app.enabled("id:question-submit")).toBe(false);
  await app.type("id:question-text:name", "Ada");
  await app.waitUntil(() => app.enabled("id:question-submit"), SLOW);
  await app.press("id:question-tab:sizes");
  await press(app, "id:question-option:sizes:L");
  await press(app, "id:question-option:sizes:S");
  await press(app, "id:question-submit");
  await over(1);
  expect(app.shows("text:Which color? Red\nWhose page? Ada\nAnything else?\nWhich sizes? Small, Large")).toBe(true);

  // Ask: words of the user's own in place of an option.
  await permit(app, session, 1, "ask");
  await send(app, ASK);
  await press(app, "id:question-own:color");
  await app.waitFor("id:question-text:color", SLOW);
  await app.type("id:question-text:color", "Teal");
  await app.press("id:question-tab:name");
  await app.type("id:question-text:name", "Bo");
  await press(app, "id:question-submit");
  await over(2);
  expect(app.shows("text:Which color? Teal\nWhose page? Bo\nAnything else?\nWhich sizes?")).toBe(true);

  // Plan: passed over.
  await permit(app, session, 2, "plan");
  await send(app, ASK);
  await press(app, "id:question-skip");
  await over(3);

  // Stopped with the form unanswered.
  await permit(app, session, 0, "auto");
  await send(app, ASK);
  await app.waitFor("id:question:color", SLOW);
  await press(app, "id:composer-stop");
  await over(4);
  expect(rows()).toEqual(["Answered", "Answered", "Skipped", "Skipped"]);
  expect(app.texts().filter((x) => x === "Which color?\nWhose page?\nAnything else?\nWhich sizes?").length).toBe(2);
  core.close();
}, 120_000);

for (const [name, agent, takes] of [["takes", "Taker", true], ["refuses", "Refuser", false]] as const) {
  test(`a queued message sent into the running turn of an agent that ${name} it ${takes ? "joins that turn, with no rewind of its own" : "stays queued and says so, and goes out after the turn"}`, async () => {
    const { app, core, session } = await begin(agent);
    await send(app, "SLOW build it");
    await app.waitFor("text:stub: started", SLOW);
    await send(app, "by the way");
    await app.waitUntil(() => app.texts().includes("by the way") && app.count("id:composer-stop") > 0, SLOW);
    let item = "";
    for (let i = 0; !item && i < 100; i++) (item = (await session()).queue?.[0]?.id ?? "") || (await app.wait(100));
    await press(app, `id:queue-steer:${item}`);
    if (takes) {
      await app.waitUntil(() => app.count(`id:queue-item:${item}`) === 0, SLOW);
    } else {
      const said = () => app.texts().some((x) => x.includes("Agent is busy; message remains queued"));
      await app.waitUntil(said, SLOW);
      expect([app.count(`id:queue-item:${item}`), app.count("id:composer-stop")]).toEqual([1, 1]);
    }
    await app.waitUntil(() => app.count("id:composer-stop") === 0 && app.texts().some((x) => x.includes(takes ? "[joined stub: by the way]" : "stub: by the way")), SLOW);
    expect(app.count("id:queue-error")).toBe(0);
    const events = await core.call("thread.read", { session: (await session()).id, thread: "main" });
    const rewinds = events.filter((e) => e.type === "user").map((e) => app.count(`id:rewind:user:${e.seq}`));
    expect(rewinds).toEqual(takes ? [1, 0] : [1, 1]);
    core.close();
  }, 120_000);
}
