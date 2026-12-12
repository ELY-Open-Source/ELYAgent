import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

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
