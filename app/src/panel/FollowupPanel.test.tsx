import { expect, open, test, type App } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

/** The field and the Ask key sit in the panel's padding with no box of their own: the same inset to the field's left, the key's right and its bottom. */
function expectInset(app: App) {
  const panel = app.layout("id:float-panel")!;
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

test("in a short compact panel the field stops growing at the room the panel has and scrolls; the Ask key stays inside at the bottom right", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", { width: 440, height: 306, platform: "windows" });
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");
  await app.type("id:followup-input", "1\n2\n3\n4\n5\n6\n7\n8");
  expect(app.layout("id:float-panel")!.height).toBe(171);
  const header = app.layout("id:panel-header")!;
  expect(app.layout("id:followup-bar")!.y).toBeGreaterThan(header.y + header.height);
  expect(expectInset(app).height).toBeLessThan(160);
});

test("in the lowest panel the flow allows, the field keeps 2 lines, scrolls past them, and the Ask key stays inside at the bottom right, compact and expanded, on the desktop and the phone", async () => {
  for (const [view, line, heights] of [
    [{ width: 920, height: 186, platform: "windows" }, 20, [146, 154]],
    [{ width: 390, height: 240, platform: "ios" }, 24, [158, 200]],
  ] as const) {
    const app = await open("./FollowupPanel.fixture.tsx", view);
    await app.waitFor("id:panel-toggle");
    await app.press("id:panel-toggle");
    await app.waitFor("id:followup-input");
    expect(app.layout("id:float-panel")!.height).toBe(heights[0]);
    expect(expectInset(app).height).toBe(line * 2);
    await app.type("id:followup-input", "1\n2\n3\n4\n5\n6\n7\n8");
    for (const [i, press] of [[0, false], [1, true]] as const) {
      if (press) await app.press("id:panel-size");
      await app.waitUntil(() => app.layout("id:float-panel")!.height === heights[i]);
      const header = app.layout("id:panel-header")!;
      expect(app.layout("id:followup-bar")!.y).toBeGreaterThan(header.y + header.height);
      const input = expectInset(app);
      expect([input.height >= line * 2, input.height < line * 8]).toEqual([true, true]);
    }
  }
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

  // Second question forwards the completed first Q&A in `earlier` and omits token text when null.
  await app.press("id:toggle-hold");
  await app.type("id:followup-input", "Does it touch disk?");
  await app.press("id:followup-ask");
  await app.waitFor("id:followup-answer-2");
  expect(app.accessibility("id:last-earlier")!.label).toBe(
    JSON.stringify([{ question: "    Why is it waiting?\n", answer: "Main loop holds **lock**." }]),
  );
  expect(app.shows("id:followup-tokens-2")).toBe(false);

  // Switching to Files and back, and closing/reopening the panel, keeps both earlier Q&A entries.
  await app.press("id:panel-tab-files");
  await app.waitFor("id:slot-files");
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:followup-answer-1");
  expect(app.shows("id:followup-answer-2")).toBe(true);

  await app.press("id:panel-close");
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
  await app.waitFor("text:Agent does not support session fork");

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

test("in the 920x206 stage left by 1200x480 with a 36pt WindowBar and 8-line composer, expanded Follow-up keeps answer history visible", async () => {
  const app = await open("./FollowupPanel.fixture.tsx", { width: 920, height: 206, platform: "windows" });
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:followup-input");
  await app.press("id:panel-size");
  await app.waitUntil(() => app.layout("id:float-panel")!.height === 173);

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
  expect(app.shows("text:Agent does not support session fork")).toBe(true);
  expect(app.accessibility("id:followup-input")!.disabled).toBe(true);
  expect(app.accessibility("id:followup-ask")!.disabled).toBe(true);
  await app.press("id:pick-s1");
  await app.waitUntil(() => !app.shows("id:followup-no-fork"));
});
