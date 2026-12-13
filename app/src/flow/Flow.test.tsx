import { expect, open, test, type App } from "nsh/test";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

/** Whether any part of the view `selector` names lies inside the window. */
function inView(app: App, selector: string): boolean {
  const box = app.layout(selector);
  return box !== null && box.y + box.height > 0 && box.y < VIEW.height;
}

test("the 4 blocks: user message, joined Markdown text, a tool call that opens to its input and output, a consult row that opens its Worker", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await app.waitFor("text:Fix the login timeout");
  expect(app.count("id:text:text:3")).toBe(1);
  expect(app.shows("text:Read auth.rs")).toBe(true);
  expect(app.shows("id:tool-icon:t1")).toBe(true);
  expect(app.shows("text:Run command")).toBe(true);
  expect(app.shows("id:tool-icon:t2")).toBe(true);
  expect(app.shows("id:failed:t2")).toBe(true);
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(false);
  expect(app.shows("id:input:t1")).toBe(false);

  await app.press("id:tool:t1");
  await app.waitFor("id:output:t1");
  expect(app.shows("id:input:t1")).toBe(true);
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(true);
  await app.press("id:tool:t1");
  await app.waitUntil(() => !app.shows("id:input:t1"));
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(false);

  await app.press("id:tool:t2");
  await app.waitFor("id:output:t2");
  expect(app.shows("id:input:t2")).toBe(false);

  expect(app.shows("text:Asked reviewer · 1m 15s")).toBe(true);
  expect(app.accessibility("id:consult:consult:7")!.label).toBe("Open reviewer thread");
  await app.press("id:consult:consult:7");
  await app.waitFor("text:opened:reviewer");
});

test("a tool call pressed again while it closes stays open", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await app.waitFor("id:tool:t1");
  await app.press("id:tool:t1");
  await app.waitFor("id:output:t1");
  await app.press("id:tool:t1");
  await app.press("id:tool:t1");
  await app.wait(1000);
  expect(app.shows("id:output:t1")).toBe(true);
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(true);
});

test("a stuck session ends the flow with its reason and Continue", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await app.waitFor("id:stuck");
  expect(app.shows("text:No progress for 3 turns")).toBe(true);
  expect(app.shows("id:stuck-detail")).toBe(false);
  await app.press("id:continue");
  await app.waitFor("text:continue:1");
});

test("a failure with no copy of its own shows the raw error under the reason", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "failed" } });
  await app.waitFor("id:stuck");
  expect(app.shows("text:Agent failed; session stopped")).toBe(true);
  expect(app.shows("text:agent exited with code 1")).toBe(true);
});

test("the desktop sets the thread in the compact type, the phone keeps its larger type", async () => {
  const desktop = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await desktop.waitFor("text:Fix the login timeout");
  expect(desktop.spanStyle("text:Fix the login timeout").fontSize).toBe(13);
  expect(desktop.spanStyle("text:Fix the login timeout").lineHeight).toBe(20);
  expect(desktop.spanStyle("text:No progress for 3 turns").lineHeight).toBe(20);
  const phone = await open("./Flow.fixture.tsx", { width: 390, height: 844, platform: "ios", storage: { scenario: "blocks" } });
  await phone.waitFor("text:Fix the login timeout");
  expect(phone.spanStyle("text:Fix the login timeout").fontSize).toBe(16);
  expect(phone.spanStyle("text:Fix the login timeout").lineHeight).toBe(24);
});

test("the flow opens at the newest page and reads the page before it near the top", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "long" } });
  await app.waitFor("text:message 60");
  expect(inView(app, "text:message 31")).toBe(false);
  expect(app.shows("text:older:0")).toBe(true);
  for (let i = 0; i < 20 && !app.shows("text:message 1"); i++) await app.scroll("id:flow", -1000);
  expect(app.shows("text:older:0")).toBe(false);
  expect(app.shows("text:message 1")).toBe(true);
});

test("older pages that join into one row that fits the window are read until the thread's start", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "merged" } });
  await app.waitFor("text:first message");
  expect(app.count("id:text:text:2")).toBe(1);
  expect(app.shows("text:older:3")).toBe(true);
});

test("Continue is disabled while Core is not connected", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "offline" } });
  await app.waitFor("id:continue");
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
});

test("a first row taller than the window read from its bottom reads no older page until the top comes near", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "tall" } });
  await app.waitFor("text:paragraph 600");
  await app.wait(500);
  expect(app.shows("text:older:0")).toBe(true);
  for (let i = 0; i < 40 && app.shows("text:older:0"); i++) await app.scroll("id:flow", -1000);
  expect(app.shows("text:older:1")).toBe(true);
  await app.wait(1000);
  expect(app.shows("text:older:1")).toBe(true);
});

test("offline, nothing is read at the top; reconnecting reads the older pages without another scroll", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "merged-offline" } });
  await app.waitFor("text:older:0");
  await app.wait(500);
  expect(app.shows("text:older:0")).toBe(true);
  await app.press("id:reconnect");
  await app.waitFor("text:first message");
  expect(app.shows("text:older:3")).toBe(true);
});

test("a consult row is disabled while Core is not connected", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "offline" } });
  await app.waitFor("id:consult:consult:7");
  expect(app.accessibility("id:consult:consult:7")!.disabled).toBe(true);
});

for (const [scenario, row] of [["tall", "the first row"], ["mixed", "a row after the page's own rows"]] as const) {
  test(`text read from an older page into ${row} leaves the shown text in place and reads one page`, async () => {
    const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: `${scenario}-offline` } });
    await app.waitFor("text:paragraph 600");
    for (let i = 0; i < 40 && !app.shows("text:paragraph 402"); i++) await app.scroll("id:flow", -1000);
    for (let i = 0; i < 40; i++) await app.scroll("id:flow", -1000).catch(() => undefined);
    await app.scroll("id:flow", 300);
    const before = app.layout("text:paragraph 410")!.y;
    await app.press("id:reconnect");
    await app.waitFor("text:older:1");
    await app.wait(1000);
    expect(app.shows("text:older:1")).toBe(true);
    expect(Math.abs(app.layout("text:paragraph 410")!.y - before)).toBeLessThan(24);
  });
}

test("multi-line tool titles prefer input.description or the first non-empty line and show tool-kind icons", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "sanitized" } });
  await app.waitFor("id:tool:m1");
  expect(app.accessibility("id:tool:m1")!.label).toBe("Run Core lint and tests");
  expect(app.shows("text:Run Core lint and tests")).toBe(true);
  expect(app.shows("id:tool-icon:m1")).toBe(true);
  expect(app.accessibility("id:tool:m2")!.label).toBe("git status --short");
  expect(app.shows("text:git status --short")).toBe(true);
  expect(app.shows("id:tool-icon:m2")).toBe(true);
});
