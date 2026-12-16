import { expect, open, test } from "nsh/test";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

test("queued messages show as cards over the input: count, text, attachments, and the ends of the order", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:queue");
  expect(app.shows("text:Queued (3)")).toBe(true);
  expect(app.shows("text:Also update the README")).toBe(true);
  expect(app.shows("text:2 attached")).toBe(true);
  expect(app.shows("id:composer-card")).toBe(true);
  expect(app.enabled("id:queue-up:q1")).toBe(false);
  expect(app.enabled("id:queue-down:q3")).toBe(false);
  expect(app.shows("text:Stop & send")).toBe(true);
});

test("move, edit, remove and stop & send go to Core as session.queue actions", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-down:q1");
  await app.waitFor("text:q2,q1,q3");
  await app.press("id:queue-up:q3");
  await app.waitFor("text:q2,q3,q1");

  await app.press("id:queue-edit:q3");
  await app.waitFor("id:queue-input:q3");
  await app.clear("id:queue-input:q3");
  expect(app.enabled("id:queue-save:q3")).toBe(false);
  await app.type("id:queue-input:q3", "And open a draft PR");
  await app.press("id:queue-save:q3");
  await app.waitFor("text:And open a draft PR");
  expect(app.shows("id:queue-input:q3")).toBe(false);

  await app.press("id:queue-edit:q2");
  await app.waitFor("id:queue-input:q2");
  expect(app.enabled("id:queue-edit:q1")).toBe(false);
  await app.press("id:queue-discard:q2");
  await app.waitFor("text:Then run the tests");

  await app.press("id:queue-remove:q2");
  await app.waitFor("text:q3,q1");
  expect(app.shows("text:Queued (2)")).toBe(true);

  await app.press("id:queue-send:q1");
  await app.waitFor("text:send:q1");
  await app.waitFor("text:Send now");
  await app.press("id:queue-remove:q3");
  await app.waitUntil(() => !app.shows("id:queue"));
});

test("a change that fails after Core already took the last message still shows its error once the cards are gone", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "vanish" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-remove:q1");
  await app.waitUntil(() => !app.shows("id:queue"));
  await app.waitFor("id:queue-error");
  expect(app.shows("text:Failed to update queue\nno queued message q1")).toBe(true);
});

test("an edited message that leaves the queue elsewhere frees the other edit buttons", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-edit:q1");
  await app.waitFor("id:queue-input:q1");
  expect(app.enabled("id:queue-edit:q2")).toBe(false);
  await app.press("id:elsewhere");
  await app.waitUntil(() => !app.shows("id:queue-input:q1"));
  expect(app.enabled("id:queue-edit:q2")).toBe(true);
});

test("a late failure stays with the session that made the change", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-remove:q1");
  await app.press("id:other-session");
  await app.wait(400);
  expect(app.shows("id:queue-error")).toBe(false);
  await app.press("id:other-session");
  await app.waitFor("id:queue-error");
});

test("leaving and coming back while stop & send is on its way allows no second change, and the other session stays free", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "slow" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-send:q1");
  await app.press("id:other-session");
  await app.waitUntil(() => app.enabled("id:queue-send:q2"));
  await app.press("id:other-session");
  await app.waitUntil(() => !app.enabled("id:queue-send:q2"));
  expect(app.enabled("id:queue-edit:q1")).toBe(false);
  await app.waitFor("text:send:q1");
  await app.waitUntil(() => app.enabled("id:queue-send:q2"));
});

test("with the keyboard up on a portrait phone a long queue leaves Send and Stop above the keyboard", async () => {
  const app = await open("./Queue.fixture.tsx", { width: 390, height: 844, platform: "android", storage: { scenario: "keyboard" } });
  await app.waitFor("id:queue");
  for (const id of ["composer-send", "composer-stop"]) {
    const box = app.layout(`id:${id}`)!;
    expect(box.y + box.height <= 400).toBe(true);
  }
});

test("a refused change shows Core's message under the list and keeps the cards", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-remove:q1");
  expect(app.enabled("id:queue-remove:q2")).toBe(false);
  await app.waitFor("id:queue-error");
  expect(app.shows("text:Failed to update queue\nmessage q1 is being sent")).toBe(true);
  expect(app.shows("text:q1,q2,q3")).toBe(true);
  expect(app.enabled("id:queue-remove:q2")).toBe(true);
});
