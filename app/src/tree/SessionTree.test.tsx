import { expect, open, test } from "nsh/test";

const SIZE = { width: 960, height: 640, platform: "windows" } as const;
const PAY = "folder:local:/work/pay";
const TOOLS = "folder:local:/work/tools";
const PLAY = "folder:local:/play/pay";

test("sessions sit under their folders, newest first; same-named folders show their parent; a row ends in Goal progress or how long ago it was active", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");

  expect(app.accessibility(`id:${PAY}:toggle`)!.label).toBe("work/pay");
  expect(app.accessibility(`id:${TOOLS}:toggle`)!.label).toBe("tools");
  expect(app.accessibility(`id:${PLAY}:toggle`)!.label).toBe("play/pay");
  expect(app.shows("id:machine:local")).toBe(false);

  // Rows are 28 high with 8 above a later folder: the highlight's geometry is this layout.
  const top = app.layout("id:session-rows")!.y;
  const order = [PAY, "session:local:swarm", "session:local:older", TOOLS, "session:local:done-goal-off", PLAY, "session:local:dup"];
  expect(order.map((id) => app.layout(`id:${id}`)!.y - top)).toEqual([0, 28, 56, 92, 120, 156, 184]);
  expect(order.map((id) => app.layout(`id:${id}`)!.height)).toEqual([28, 28, 28, 28, 28, 28, 28]);

  expect(app.accessibility("id:session:local:swarm")!.label).toBe("Running, 123456789012345678901234567890, 12/40 · 2 [!]");
  expect(app.accessibility("id:session:local:older")!.label).toBe("Waiting, Login timeout fix, now");
  expect(app.accessibility("id:session:local:done-goal-off")!.label).toBe("Done, Upgrade toolchain, 3h");
  expect(app.accessibility("id:session:local:dup")!.label).toBe("Waiting, Pay sandbox, 2d");
  expect(app.layout("id:sidebar")!.width).toBe(280);
});

test("Workers show under the selected session only, and a press on one opens its thread", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  expect(app.shows("id:worker:local:swarm:advisor")).toBe(false);

  await app.press("id:session:local:swarm");
  await app.waitFor("text:local:swarm:main");
  await app.waitFor("id:worker:local:swarm:reviewer");
  expect(app.accessibility("id:session:local:swarm")!.selected).toBe(true);
  const swarm = app.layout("id:session:local:swarm")!.y;
  expect(app.layout("id:worker:local:swarm:advisor")!.y).toBe(swarm + 28);
  expect(app.layout("id:worker:local:swarm:reviewer")!.y).toBe(swarm + 56);
  expect(app.layout("id:session:local:older")!.y).toBe(swarm + 84);

  await app.press("id:worker:local:swarm:reviewer");
  await app.waitFor("text:local:swarm:reviewer");
  expect(app.accessibility("id:worker:local:swarm:reviewer")!.selected).toBe(true);

  await app.press("id:session:local:older");
  await app.waitFor("text:local:older:main");
  await app.waitUntil(() => !app.shows("id:worker:local:swarm:advisor"));

  await app.press("id:new-session");
  await app.waitFor("text:new:1:none");
});

test("a folder collapses and expands from its row and keeps the selection inside it", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  await app.press("id:session:local:swarm");
  await app.waitFor("id:worker:local:swarm:advisor");

  await app.press(`id:${PAY}:toggle`);
  await app.waitUntil(() => !app.shows("id:session:local:swarm") && !app.shows("id:worker:local:swarm:advisor") && !app.shows("id:session:local:older"));
  expect(app.accessibility(`id:${PAY}:toggle`)!.expanded).toBe(false);
  expect(app.shows("text:local:swarm:main")).toBe(true);
  expect(app.layout(`id:${TOOLS}`)!.y - app.layout("id:session-rows")!.y).toBe(36);

  await app.press(`id:${PAY}:toggle`);
  await app.waitFor("id:worker:local:swarm:reviewer");
  expect(app.accessibility(`id:${PAY}:toggle`)!.expanded).toBe(true);
  expect(app.accessibility("id:session:local:swarm")!.selected).toBe(true);
});

test("rows a change takes out fade where they were while the rest close up; with reduced motion they go at once", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, clock: {}, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  const top = app.layout("id:session-rows")!.y;
  app.clock!.pause();
  await app.press(`id:${PAY}:toggle`);
  expect(app.layout("id:session:local:swarm")!.y - top).toBe(28);
  expect(app.layout("id:session:local:older")!.y - top).toBe(56);
  expect(app.layout(`id:${TOOLS}`)!.y - top).toBe(36);
  await app.clock!.runFor(300);
  await app.waitUntil(() => !app.shows("id:session:local:swarm") && !app.shows("id:session:local:older"));

  const still = await open("./SessionTree.fixture.tsx", { ...SIZE, reducedMotion: true, storage: { scenario: "single" } });
  await still.waitFor("id:session:local:swarm");
  await still.press(`id:${PAY}:toggle`);
  expect(still.shows("id:session:local:swarm")).toBe(false);
});

test("a folder's ＋ shows on hover or keyboard focus and starts a session in that folder", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  expect(app.viewStyle(`id:${TOOLS}:new`)!.opacity).toBe(0);
  expect(app.accessibility(`id:${TOOLS}:new`)!.label).toBe("New session in tools");

  await app.hover(`id:${TOOLS}`);
  await app.waitUntil(() => app.viewStyle(`id:${TOOLS}:new`)!.opacity === 1);
  await app.press(`id:${TOOLS}:new`);
  await app.waitFor("text:new:1:local:/work/tools");
  expect(app.accessibility(`id:${TOOLS}:toggle`)!.expanded).toBe(true);

  await app.hover("id:sel");
  await app.waitUntil(() => app.viewStyle(`id:${TOOLS}:new`)!.opacity === 0);
  expect(app.viewStyle(`id:${PAY}:new`)!.opacity).toBe(0);
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.viewStyle(`id:${PAY}:new`)!.opacity === 1);
  expect(app.viewStyle(`id:${TOOLS}:new`)!.opacity).toBe(0);
});

test("with more machines each has a header in directory order; an offline machine's section is dimmed and does nothing", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "multi" } });
  await app.waitFor("id:session:mac:a");

  expect(app.accessibility("id:machine:mac")!.label).toBe("Mac-M4");
  expect(app.accessibility("id:machine:linux")!.label).toBe("Omarchy, Offline");
  expect(app.layout("id:machine:mac")!.y).toBeLessThan(app.layout("id:session:mac:a")!.y);
  expect(app.layout("id:session:mac:a")!.y).toBeLessThan(app.layout("id:machine:linux")!.y);
  expect(app.layout("id:machine:linux")!.y).toBeLessThan(app.layout("id:session:linux:b")!.y);

  for (const id of ["machine:linux", "folder:linux:/home/dev/csv", "session:linux:b"]) {
    expect(app.viewStyle(`id:${id}`)!.effectiveOpacity).toBeLessThan(0.6);
  }
  expect(app.viewStyle("id:session:mac:a")!.effectiveOpacity).toBe(1);
  expect(app.accessibility("id:session:linux:b")!.disabled).toBe(true);
  await expect(app.press("id:session:linux:b")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:folder:linux:/home/dev/csv:toggle")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:folder:linux:/home/dev/csv:new")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("text:none")).toBe(true);

  await app.press("id:session:mac:a");
  await app.press("id:worker:mac:a:reviewer");
  await app.waitFor("text:mac:a:reviewer");
  await app.press("id:new-session");
  await app.waitFor("text:new:1:none");
});

test("New session is disabled when every machine is offline; Settings sits at the bottom and shows when it is open", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "all-offline" } });
  await app.waitFor("id:session:linux:off");
  await expect(app.press("id:new-session")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("text:new:0:none")).toBe(true);

  const sidebar = app.layout("id:sidebar")!;
  const settings = app.layout("id:open-settings")!;
  expect(settings.y + settings.height).toBe(sidebar.y + sidebar.height - 16);
  await app.press("id:open-settings");
  await app.waitFor("text:settings:true");
  expect(app.accessibility("id:open-settings")!.selected).toBe(true);
});

test("a row with the keyboard focus keeps it while another session's activity moves above it", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:swarm");
  // New session, the folder, its ＋, then the first session.
  for (let i = 0; i < 4; i++) await app.keyboard.press("tab");
  await app.host.send("bump");
  await app.waitUntil(() => app.layout("id:session:local:older")!.y < app.layout("id:session:local:swarm")!.y);
  await app.keyboard.press("enter");
  await app.waitFor("text:local:swarm:main");
});

test("how long ago a session was active moves on every minute", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, clock: {}, storage: { scenario: "single" } });
  const older = () => app.accessibility("id:session:local:older")?.label ?? "";
  await app.waitUntil(() => older() === "Waiting, Login timeout fix, now");
  await app.clock!.runFor(60_000);
  await app.waitUntil(() => older() === "Waiting, Login timeout fix, 1m");
  expect(app.accessibility("id:session:local:done-goal-off")!.label).toBe("Done, Upgrade toolchain, 3h");
  await app.clock!.runFor(59 * 60_000);
  await app.waitUntil(() => older() === "Waiting, Login timeout fix, 1h");
});
