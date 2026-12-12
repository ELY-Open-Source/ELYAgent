import { expect, open, test } from "nsh/test";

test("single machine renders 2-level tree sorted by activity, hides machine name, and shows Goal progress only when enabled", async () => {
  const app = await open("./SessionTree.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");

  expect(app.shows("text:123456789012345678901234567890")).toBe(true);
  // A done session keeps its status dot.
  expect(app.accessibility("id:session:local:done-goal-off")!.label).toBe("Done, Upgrade toolchain");

  // Single machine hides machine name.
  expect(app.shows("id:machine:local:swarm")).toBe(false);

  // Goal progress shown on Goal-enabled session, omitted when Goal is off.
  expect(app.shows("text:12/40 · 2 [!]")).toBe(true);
  expect(app.shows("id:progress:local:done-goal-off")).toBe(false);

  // Only Swarm session has level-2 Worker rows.
  expect(app.shows("id:worker:local:swarm:advisor")).toBe(true);
  expect(app.shows("id:worker:local:swarm:reviewer")).toBe(true);
  expect(app.shows("id:worker:local:older:advisor")).toBe(false);

  // Sorted by active descending: swarm (500) above older (200) above done-goal-off (100).
  const ySwarm = app.layout("id:session:local:swarm")!.y;
  const yAdvisor = app.layout("id:worker:local:swarm:advisor")!.y;
  const yOlder = app.layout("id:session:local:older")!.y;
  const yDone = app.layout("id:session:local:done-goal-off")!.y;
  expect(ySwarm).toBeLessThan(yAdvisor);
  expect(yAdvisor).toBeLessThan(yOlder);
  expect(yOlder).toBeLessThan(yDone);

  // Selecting session and worker rows updates selection and accessibility state.
  await app.press("id:session:local:older");
  await app.waitFor("text:local:older:main");
  expect(app.accessibility("id:session:local:older")!.selected).toBe(true);

  await app.press("id:worker:local:swarm:reviewer");
  await app.waitFor("text:local:swarm:reviewer");
  expect(app.accessibility("id:worker:local:swarm:reviewer")!.selected).toBe(true);

  // New button fires onNew.
  await app.press("id:new-session");
  await app.waitFor("text:new:1");
});

test("multi-machine shows machine names and dims/disables offline machine sessions and workers", async () => {
  const app = await open("./SessionTree.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { scenario: "multi" } });
  await app.waitFor("id:session:mac:a");

  // Multi-machine displays machine names on every session.
  expect(app.shows("id:machine:mac:a")).toBe(true);
  expect(app.shows("id:machine:linux:b")).toBe(true);
  expect(app.shows("text:Mac-M4")).toBe(true);
  expect(app.shows("text:Omarchy")).toBe(true);

  // Activity sort works across machines: linux:b (600) sits above mac:a (300).
  expect(app.layout("id:session:linux:b")!.y).toBeLessThan(app.layout("id:session:mac:a")!.y);

  // Offline machine rows are dimmed and disabled; presses are rejected.
  expect(app.viewStyle("id:session:linux:b")!.effectiveOpacity).toBeLessThan(0.6);
  expect(app.viewStyle("id:session:mac:a")!.effectiveOpacity).toBe(1);
  expect(app.accessibility("id:session:linux:b")!.disabled).toBe(true);
  expect(app.accessibility("id:worker:linux:b:writer")!.disabled).toBe(true);
  expect(app.viewStyle("id:worker:linux:b:writer")!.effectiveOpacity).toBeLessThan(0.6);
  await expect(app.press("id:session:linux:b")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:worker:linux:b:writer")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("text:none")).toBe(true);

  // Online machine sessions and workers remain interactive.
  await app.press("id:worker:mac:a:reviewer");
  await app.waitFor("text:mac:a:reviewer");
  await app.press("id:new-session");
  await app.waitFor("text:new:1");
});

test("new session button is disabled when every machine is offline", async () => {
  const app = await open("./SessionTree.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { scenario: "all-offline" } });
  await app.waitFor("id:session:linux:off");
  await expect(app.press("id:new-session")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("text:new:0")).toBe(true);
});

test("a row with the keyboard focus keeps it while another session's activity moves above it", async () => {
  const app = await open("./SessionTree.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { scenario: "single", bump: "1000" } });
  await app.waitFor("id:session:local:swarm");
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.layout("id:session:local:older")!.y < app.layout("id:session:local:swarm")!.y);
  await app.keyboard.press("enter");
  await app.waitFor("text:local:swarm:main");
});
