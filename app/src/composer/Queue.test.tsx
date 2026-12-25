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

test("the send key (A77): with Return set, Return sends and Shift+Return breaks the line; with Ctrl+Return set, Return breaks the line and Ctrl+Return sends; a queued edit saves the same way; without a send key both break the line (T127)", async () => {
  const enter = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running", sendKey: "enter" } });
  await enter.waitFor("id:queue");
  await enter.type("id:composer-input", "hi");
  await enter.submit("id:composer-input");
  await enter.waitFor("text:sent:hi");
  expect(enter.value("id:composer-input")).toBe("");
  await enter.type("id:composer-input", "a");
  await enter.keyboard.press("shift+enter");
  await enter.type("id:composer-input", "b");
  expect(enter.value("id:composer-input")).toBe("a\nb");
  await enter.press("id:queue-edit:q1");
  await enter.clear("id:queue-input:q1");
  await enter.type("id:queue-input:q1", "one");
  await enter.keyboard.press("shift+enter");
  await enter.type("id:queue-input:q1", "two");
  await enter.submit("id:queue-input:q1");
  await enter.waitFor("text:edit:q1");
  expect([enter.shows("text:one\ntwo"), enter.value("id:composer-input")]).toEqual([true, "a\nb"]);

  const mod = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running", sendKey: "mod-enter" } });
  await mod.waitFor("id:queue");
  await mod.type("id:composer-input", "hi");
  await mod.submit("id:composer-input");
  expect([mod.value("id:composer-input"), mod.shows("text:-")]).toEqual(["hi\n", true]);
  await mod.keyboard.press("mod+enter");
  await mod.waitFor("text:sent:hi\n");
  await mod.type("id:composer-input", "keep");
  await mod.press("id:queue-edit:q1");
  await mod.clear("id:queue-input:q1");
  await mod.type("id:queue-input:q1", "one");
  await mod.submit("id:queue-input:q1");
  expect(mod.value("id:queue-input:q1")).toBe("one\n");
  await mod.keyboard.press("mod+enter");
  await mod.waitFor("text:edit:q1");
  expect([mod.value("id:composer-input"), mod.shows("text:one\n")]).toEqual(["keep", true]);

  const none = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await none.waitFor("id:queue");
  await none.type("id:composer-input", "hi");
  await none.submit("id:composer-input");
  await none.keyboard.press("mod+enter");
  expect([none.value("id:composer-input"), none.shows("text:-")]).toEqual(["hi\n", true]);
  await none.press("id:queue-edit:q1");
  await none.clear("id:queue-input:q1");
  await none.type("id:queue-input:q1", "one");
  await none.submit("id:queue-input:q1");
  await none.keyboard.press("mod+enter");
  expect([none.value("id:queue-input:q1"), none.shows("text:-")]).toEqual(["one\n", true]);
});

test("with Ctrl+Return set, a queued edit whose message leaves elsewhere, or whose edit closes elsewhere, while its input has the focus leaves no binding: the next edit, not focused, does not save on Ctrl+Return (T127)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running", sendKey: "mod-enter" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-edit:q1");
  await app.type("id:queue-input:q1", " now");
  await app.host.send("drop");
  await app.waitUntil(() => !app.shows("id:queue-input:q1"));
  await app.press("id:queue-edit:q2");
  await app.waitFor("id:queue-input:q2");
  await app.keyboard.press("mod+enter");
  expect(app.shows("text:-")).toBe(true);
  await app.type("id:queue-input:q2", " later");
  await app.host.send("close");
  await app.waitUntil(() => !app.shows("id:queue-input:q2"));
  await app.press("id:queue-edit:q2");
  await app.waitFor("id:queue-input:q2");
  await app.keyboard.press("mod+enter");
  expect(app.shows("text:-")).toBe(true);
});

test("a queued message whose turn ends while it is being edited leaves the changed text in the draft; an unchanged edit leaves the draft as it was (T167)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "running" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-edit:q1");
  await app.waitFor("id:queue-input:q1");
  await app.host.send("drop");
  await app.waitUntil(() => !app.shows("id:queue-input:q1"));
  expect(app.value("id:composer-input")).toBe("");
  await app.press("id:queue-edit:q2");
  await app.type("id:queue-input:q2", " now");
  await app.host.send("drop");
  await app.waitUntil(() => !app.shows("id:queue-input:q2"));
  expect(app.value("id:composer-input")).toBe("Then run the tests now");
  expect(app.enabled("id:queue-edit:q3")).toBe(true);
});

test("a stop that fails shows why under the input while its turn runs: the turn ending or the next turn starting takes it away (T167)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "stopfail" } });
  await app.waitFor("id:composer-stop");
  await app.press("id:composer-stop");
  await app.waitFor("text:Failed to stop: the turn already ended");
  await app.press("id:other-session");
  await app.waitUntil(() => !app.shows("id:stop-error"));
  await app.press("id:other-session");
  await app.waitFor("id:stop-error");
  await app.host.send("next");
  await app.waitUntil(() => !app.shows("id:stop-error"));
  await app.press("id:composer-stop");
  await app.waitFor("id:stop-error");
  await app.host.send("idle");
  await app.waitUntil(() => !app.shows("id:stop-error"));
});

test("a stop that fails after its turn gave way to the next one shows nothing (T167)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "stopfail-slow" } });
  await app.waitFor("id:composer-stop");
  await app.press("id:composer-stop");
  await app.host.send("next");
  await app.waitUntil(() => app.enabled("id:composer-stop"));
  expect(app.shows("id:stop-error")).toBe(false);
});

test("a failed stop while a request waits shows once, over the cards, for the turn (T167)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, height: 1000, storage: { scenario: "stopfail-ask" } });
  await app.waitFor("id:approval");
  await app.press("id:composer-stop");
  await app.waitFor("id:stop-error");
  expect(app.shows("text:Failed to stop: the turn already ended")).toBe(true);
  expect(app.shows("id:approval-stop-error")).toBe(false);
  await app.press("id:other-session");
  await app.press("id:other-session");
  await app.waitFor("id:stop-error");
});

test("on a compact height a failed stop takes the notes slot over an open queued edit (T167)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "stopfail" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-edit:q1");
  await app.waitFor("id:queue-input:q1");
  await app.host.send("tight");
  await app.waitFor("id:composer-stop");
  expect(app.shows("id:queue-input:q1")).toBe(true);
  await app.press("id:composer-stop");
  await app.waitFor("id:stop-error");
  expect(app.shows("id:queue-input:q1")).toBe(false);
});

test("on a short window the queue gets back the room a failed stop's line took once the turn ends (T167)", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "stopfail-short" } });
  await app.waitFor("id:queue-list");
  await app.wait(300);
  const before = app.layout("id:queue-list")!.height;
  await app.press("id:composer-stop");
  await app.waitFor("id:stop-error");
  await app.waitUntil(() => (app.layout("id:queue-list")?.height ?? before) < before);
  await app.host.send("idle");
  await app.waitUntil(() => !app.shows("id:stop-error"));
  await app.waitUntil(() => app.layout("id:queue-list")?.height === before);
});

test("T207: a queued message sent while its saved edit is on its way does not come back into the draft; one whose edit Core refused does", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "sent" } });
  await app.waitFor("id:queue");
  await app.press("id:queue-edit:q1");
  await app.type("id:queue-input:q1", " now");
  await app.press("id:queue-save:q1");
  await app.waitUntil(() => !app.shows("id:queue-input:q1"));
  await app.waitFor("text:edit:q1");
  await app.wait(50);
  expect(app.value("id:composer-input")).toBe("");

  const refused = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "vanish" } });
  await refused.waitFor("id:queue");
  await refused.press("id:queue-edit:q1");
  await refused.type("id:queue-input:q1", " now");
  await refused.press("id:queue-save:q1");
  await refused.waitUntil(() => refused.value("id:composer-input") === "Also update the README now");
});

test("T229: with an agent that takes a message into its running turn a queued one can be steered in; one it does not take stays queued and says so while it is; idle, or with another agent, there is no such key", async () => {
  const app = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario: "steer" } });
  await app.waitFor("id:queue-steer:q1");
  await app.press("id:queue-steer:q1");
  await app.waitFor("text:steer:q1");
  await app.waitUntil(() => app.count("id:queue-item:q1") === 0);
  await app.host.send("idle");
  await app.waitUntil(() => app.count("id:queue-steer:q2") === 0);
  for (const scenario of ["steer-refused", "steer-kept"]) {
    const refused = await open("./Queue.fixture.tsx", { ...VIEW, storage: { scenario } });
    await refused.waitFor("id:queue-steer:q1");
    await refused.press("id:queue-steer:q1");
    await refused.waitFor("id:queue-error");
    expect([scenario, refused.count("id:queue-item:q1"), refused.accessibility("id:queue-error")!.name]).toEqual([scenario, 1, "Failed to update queue\nAgent is busy; message remains queued"]);
    // Sent after the turn, it is no longer queued, nor said to be.
    await refused.host.send("gone", "q1");
    await refused.waitUntil(() => refused.count("id:queue-error") === 0);
  }
  const plain = await open("./Queue.fixture.tsx", VIEW);
  await plain.waitFor("id:queue-send:q1");
  expect(plain.count("id:queue-steer:q1")).toBe(0);
});
