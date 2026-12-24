import { expect, open, test, type App } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

/** The field and the Ask key sit in the panel's padding with no box of their own: the same inset to the field's left, the key's right and its bottom. */
function expectInset(app: App) {
  const panel = app.layout("id:panel-body")!;
  const bar = app.layout("id:followup-bar")!;
  const input = app.layout("id:followup-input")!;
  const ask = app.layout("id:followup-ask")!;
  expect([input.x, ask.x + ask.width, ask.y + ask.height]).toEqual([bar.x, bar.x + bar.width, bar.y + bar.height]);
  expect(input.y + input.height).toBe(ask.y + ask.height);
  const inset = input.x - panel.x;
  expect([panel.x + panel.width - (ask.x + ask.width), panel.y + panel.height - (ask.y + ask.height)]).toEqual([inset, inset]);
  return input;
}

test("the follow-up input has no label and no box inside the panel; it grows like the input card's, 2 lines to 8, with the Ask key at the bottom right", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");
  expect([app.shows("text:Follow-up question"), app.shows("text:FOLLOW-UP QUESTION")]).toEqual([false, false]);
  expect(app.accessibility("id:followup-input")!.label).toBe("Follow-up question");
  expect(expectInset(app).height).toBe(40);
  await app.type("id:followup-input", "one\ntwo\nthree");
  expect(expectInset(app).height).toBe(60);
  await app.type("id:followup-input", "\n4\n5\n6\n7\n8\n9\n10");
  expect(expectInset(app).height).toBe(160);
});

test("in a short dock the field keeps 2 lines, scrolls past them, and the Ask key stays inside at the bottom right", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", { width: 480, height: 220, platform: "windows" });
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");
  expect(app.layout("id:dock-panel")!.width).toBe(240);
  expect(expectInset(app).height).toBe(40);
  await app.type("id:followup-input", "1\n2\n3\n4\n5\n6\n7\n8");
  const header = app.layout("id:panel-header")!;
  expect(app.layout("id:followup-bar")!.y).toBeGreaterThan(header.y + header.height);
  const input = expectInset(app);
  expect([input.height >= 40, input.height < 160]).toEqual([true, true]);
});

test("follow-up shows pending state, renders markdown answer with optional tokens, sends earlier Q&A, and keeps history across tab switch and reopen", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");

  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");

  // Hold the first request so we can observe the pending spinner before answer arrives.
  await app.press("id:toggle-hold");
  await app.type("id:followup-input", "    Why is it waiting?\n");
  await app.press("id:followup-ask");
  await app.waitFor("id:followup-pending-1");
  expect(app.accessibility("id:last-asked")!.label).toBe(JSON.stringify({ session: "s1", question: "    Why is it waiting?\n" }));
  expect(app.accessibility("id:last-earlier")!.label).toBe("[]");

  await app.press("id:release-hold");
  await app.waitFor("id:followup-answer-1");
  await app.waitFor("text:42 tokens");
  expect(app.shows("id:followup-pending-1")).toBe(false);
  const span = (text: string) => app.spanStyle(`id:followup-answer-1 >> text:${text}`);
  expect([span("holds").fontWeight, span("lock").fontWeight, span("lock").fontFamily]).toEqual([700, 400, "Maple Mono NF CN"]);

  // Second question forwards the completed first Q&A in `earlier` and omits token text when null.
  await app.press("id:toggle-hold");
  await app.type("id:followup-input", "Does it touch disk?");
  await app.press("id:followup-ask");
  await app.waitFor("id:followup-answer-2");
  expect(app.accessibility("id:last-earlier")!.label).toBe(
    JSON.stringify([{ question: "    Why is it waiting?\n", answer: "Main loop **holds `lock`**." }]),
  );
  expect(app.shows("id:followup-tokens-2")).toBe(false);

  // Switching to Files and back, and closing/reopening the panel, keeps both earlier Q&A entries.
  await app.press("id:panel-tab-files");
  await app.waitFor("id:slot-files");
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:followup-answer-1");
  expect(app.shows("id:followup-answer-2")).toBe(true);

  await app.press("id:panel-toggle");
  await app.waitUntil(() => !app.shows("id:followup-panel"));
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-answer-1");
  expect(app.shows("id:followup-answer-2")).toBe(true);
});

test("follow-up displays unavailable reasons per answer without locking input, allows recovery, and shows verbatim login errors", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");

  // Session s2 returns no_fork -> renders unavailable copy on that answer.
  await app.press("id:pick-s2");
  await app.type("id:followup-input", "Can you fork?");
  await app.press("id:followup-ask");
  await app.waitFor("text:Agent does not support fork");

  // Session s3 returns worker_mode_required first, then succeeds once Worker mode is fixed without reconnecting.
  await app.press("id:pick-s3");
  await app.type("id:followup-input", "Check read-only");
  await app.press("id:followup-ask");
  await app.waitFor("text:Agent has no read-only Worker mode");
  await app.type("id:followup-input", "Try after fix");
  await app.press("id:followup-ask");
  await app.waitFor("text:11 tokens");
  expect(app.accessibility("id:last-earlier")!.label).toBe("[]");

  // Session s4 returns needs_login -> shows localized heading and verbatim ACP error.
  await app.press("id:pick-s4");
  await app.type("id:followup-input", "Try now");
  await app.press("id:followup-ask");
  await app.waitFor("id:followup-error-detail-4");
  expect(app.shows("text:Agent requires sign-in")).toBe(true);
  expect(app.shows("text:Please log in to use Devin")).toBe(true);

  // Going offline disables asking without wiping history.
  await app.type("id:followup-input", "Offline test");
  await app.press("id:toggle-online");
  expect(app.accessibility("id:followup-ask")!.disabled).toBe(true);
});

test("in the dock of the smallest window (720x480 less the 36pt WindowBar), Follow-up keeps answer history visible", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", { width: 440, height: 444, platform: "windows" });
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");

  await app.type("id:followup-input", "Check short viewport");
  await app.press("id:followup-ask");
  await app.waitFor("id:followup-answer-1");

  const list = app.layout("id:followup-list")!;
  const answer = app.layout("id:followup-answer-1")!;
  expect(list.height).toBeGreaterThanOrEqual(40);
  expect(answer.height).toBeGreaterThan(0);
});

test("an agent whose capabilities say it cannot fork shows the reason up front and locks the input before any question", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");
  expect(app.shows("id:followup-no-fork")).toBe(false);
  await app.press("id:pick-s5");
  await app.waitFor("id:followup-no-fork");
  expect(app.shows("text:Agent does not support fork")).toBe(true);
  expect(app.accessibility("id:followup-input")!.disabled).toBe(true);
  expect(app.accessibility("id:followup-ask")!.disabled).toBe(true);
  await app.press("id:pick-s1");
  await app.waitUntil(() => !app.shows("id:followup-no-fork"));
});

test("the follow-up input follows the send key: Return asks with Return set; with Ctrl+Return set Return breaks the line and Ctrl+Return asks; without a send key both break the line (T127)", async () => {
  const enter = await open("./FollowupPanel.fixture.tsx", { ...VIEW, storage: { sendKey: "enter" } });
  await enter.waitFor("id:panel-toggle");
  await enter.press("id:panel-toggle");
  await enter.type("id:followup-input", "Why");
  await enter.keyboard.press("shift+enter");
  await enter.type("id:followup-input", "now");
  await enter.submit("id:followup-input");
  await enter.waitUntil(() => enter.accessibility("id:last-asked")!.label === JSON.stringify({ session: "s1", question: "Why\nnow" }));

  const mod = await open("./FollowupPanel.fixture.tsx", { ...VIEW, storage: { sendKey: "mod-enter" } });
  await mod.waitFor("id:panel-toggle");
  await mod.press("id:panel-toggle");
  await mod.type("id:followup-input", "Why");
  await mod.submit("id:followup-input");
  expect([mod.value("id:followup-input"), mod.accessibility("id:last-asked")?.label ?? ""]).toEqual(["Why\n", ""]);
  await mod.keyboard.press("mod+enter");
  await mod.waitUntil(() => mod.accessibility("id:last-asked")!.label === JSON.stringify({ session: "s1", question: "Why\n" }));

  const none = await open("./FollowupPanel.fixture.tsx", VIEW);
  await none.waitFor("id:panel-toggle");
  await none.press("id:panel-toggle");
  await none.type("id:followup-input", "Why");
  await none.submit("id:followup-input");
  await none.keyboard.press("mod+enter");
  expect([none.value("id:followup-input"), none.accessibility("id:last-asked")?.label ?? ""]).toEqual(["Why\n", ""]);
});

test("T155: the follow-up shows the session's model and level and asks on those picked for its session; the level list follows the picked model and another session asks on its own", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", VIEW);
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-model");
  await app.waitFor("id:followup-level");
  expect([app.accessibility("id:followup-model")!.label, app.accessibility("id:followup-model")!.value, app.shows("text:Model One"), app.shows("text:High")]).toEqual(["Model", "Model One, m1", true, true]);
  await app.press("id:followup-model");
  await app.waitFor("id:followup-model:menu");
  await app.press("id:followup-model:item:1");
  await app.waitUntil(() => app.shows("text:Model Two") && !app.shows("text:High"));
  await app.press("id:followup-level");
  await app.waitFor("id:followup-level:menu");
  await app.press("id:followup-level:item:2");
  await app.type("id:followup-input", "Which model?");
  await app.press("id:followup-ask");
  await app.waitUntil(() => app.accessibility("id:last-pick")?.label === JSON.stringify({ model: "m2", level: "high" }));
  await app.press("id:pick-s2");
  await app.waitUntil(() => !app.shows("id:followup-level"));
  await app.type("id:followup-input", "And here?");
  await app.press("id:followup-ask");
  await app.waitUntil(() => app.accessibility("id:last-pick")?.label === JSON.stringify({ model: null, level: null }));
});

test("T207: the follow-up's picked model and level outlive a tab switch and a closed panel, and the next question asks on them", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", VIEW);
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-model");
  await app.press("id:followup-model");
  await app.waitFor("id:followup-model:menu");
  await app.press("id:followup-model:item:1");
  await app.waitFor("text:Model Two");
  await app.press("id:followup-level");
  await app.waitFor("id:followup-level:menu");
  await app.press("id:followup-level:item:2");
  await app.press("id:panel-tab-files");
  await app.waitFor("id:slot-files");
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:followup-model");
  expect([app.shows("text:Model Two"), app.shows("text:High")]).toEqual([true, true]);
  await app.press("id:panel-toggle");
  await app.waitUntil(() => !app.shows("id:followup-panel"));
  await app.press("id:panel-toggle");
  await app.type("id:followup-input", "Still there?");
  await app.press("id:followup-ask");
  await app.waitUntil(() => app.accessibility("id:last-pick")?.label === JSON.stringify({ model: "m2", level: "high" }));
});

test("T211: a question past one 8 MiB frame goes nowhere by the send key or Return, stays in the input and says why, as in the message input; one that fits is sent by either", async () => {
  const app = await open("./Asks.props.fixture.tsx", { width: 440, height: 600, platform: "windows" });
  await app.waitFor("id:followup-input");
  const asked = () => JSON.parse(app.accessibility("id:asked")!.label!) as number[];
  const held = () => (app.value("id:followup-input") ?? "").length;
  const type = async (count: number) => {
    await app.host.send("text", { unit: "文", count });
    await app.waitUntil(() => held() === count);
  };
  const [over, fits] = [Math.ceil((8 * 1024 * 1024) / 3), Math.floor((8 * 1024 * 1024 - 8 * 1024) / 3)];
  await app.type("id:followup-input", "x");
  await type(over);
  await app.keyboard.press("enter");
  await app.press("id:followup-ask").catch(() => {});
  await app.wait(50);
  expect([asked(), held(), app.shows("id:followup-too-long")]).toEqual([[], over, true]);
  await type(fits);
  expect(app.shows("id:followup-too-long")).toBe(false);
  await app.keyboard.press("enter");
  await app.waitUntil(() => asked().length === 1 && held() === 0);
  await type(fits);
  await app.press("id:followup-ask");
  await app.waitUntil(() => asked().length === 2 && held() === 0);
  expect(asked()).toEqual([fits, fits]);
}, 60_000);
