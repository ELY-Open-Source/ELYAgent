import { expect, open, test, type App } from "nsh/test";
import { openSetup } from "../composer/openSetup";
import { inflateSync } from "zlib";
import { swipeBackDecision } from "./MobileShell";

type Offsets = { detail: number; worker: number; dir: number; page: number; detailCover: number; detailShown: number; pageShown: number; dirShown: number; dirCover: number };

const HOST = {};

const IPHONE = {
  width: 390,
  height: 844,
  platform: "ios" as const,
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
  host: HOST,
};

const ANDROID = {
  width: 390,
  height: 844,
  platform: "android" as const,
  safeArea: { top: 36, bottom: 24, left: 0, right: 0 },
  host: HOST,
};

let nextOffsetSeq = 0;

async function readOffsets(app: App): Promise<Offsets> {
  const prev = app.texts().find((s) => s.startsWith("offsets:")) ?? "";
  nextOffsetSeq += 1;
  await app.host.send("read-offsets", nextOffsetSeq);
  await app.waitUntil(() => {
    const cur = app.texts().find((s) => s.startsWith("offsets:")) ?? "";
    return cur.length > 0 && cur !== prev;
  });
  const line = app.texts().find((s) => s.startsWith("offsets:"))!;
  return JSON.parse(line.slice(line.indexOf("{"))) as Offsets;
}

test("swipeBackDecision projects release velocity 0.2 s ahead across screen width", () => {
  expect(swipeBackDecision(40, 0, 390)).toBe("stay");
  expect(swipeBackDecision(60, 900, 390)).toBe("pop");
  expect(swipeBackDecision(230, 0, 390)).toBe("pop");
  expect(swipeBackDecision(210, -400, 390)).toBe("stay");
});

test("two-level phone navigation keeps unselected Swarm Workers collapsed (A42), reaches Workers in 2 taps, and reveals main thread on Worker swipe-back", async () => {
  const app = await open("./MobileShell.fixture.tsx", IPHONE);
  await app.waitFor("id:session:m1:s1");

  // Level 1 respects top & bottom safe areas, uses phone 44 pt rows, and does NOT expand Workers when unselected (A42).
  const newBtn = app.layout("id:new-session")!;
  const settingsBtn = app.layout("id:open-settings")!;
  const sessionRow = app.layout("id:session:m1:s1")!;
  expect(newBtn.y).toBeGreaterThanOrEqual(IPHONE.safeArea.top);
  expect(settingsBtn.y + settingsBtn.height).toBeLessThanOrEqual(IPHONE.height - IPHONE.safeArea.bottom);
  expect(sessionRow.height).toBe(44);
  expect(app.shows("id:worker:m1:s1:reviewer")).toBe(false);
  expect(app.spanStyle("id:title:m1:s1 >> text:Ship phone UI").fontSize).toBe(16);
  expect(app.viewStyle("id:folder:m1:/work/ely:new")!.opacity).toBe(1);
  expect(app.shows("id:mobile-detail")).toBe(false);

  // Two-tap path (Acceptance 23): tap Swarm session -> Level 2 Main opens with horizontal WorkerStrip.
  await app.press("id:session:m1:s1");
  await app.waitFor("id:mobile-detail");
  await app.waitFor("id:main-marker");
  const header = app.layout("id:thread-header")!;
  const composer = app.layout("id:composer")!;
  const fab = app.layout("id:panel-toggle")!;
  expect(header.y).toBeGreaterThanOrEqual(IPHONE.safeArea.top);
  expect(composer.y + composer.height).toBeLessThanOrEqual(IPHONE.height - IPHONE.safeArea.bottom);
  expect(fab.y + fab.height).toBeLessThan(composer.y);
  expect(app.accessibility("id:thread-title")!.label).toBe("Ship phone UI");
  expect(app.spanStyle("id:thread-title >> text:Ship phone UI").fontSize).toBe(18);
  expect(app.accessibility("id:thread-back")!.label).toBe("Back");
  expect(app.shows("id:worker-jump:reviewer")).toBe(true);

  // Open BottomDrawer from FAB, verify slot, close it.
  await app.press("id:panel-toggle");
  await app.waitFor("id:bottom-drawer");
  expect(app.shows("id:drawer-changes")).toBe(true);
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:drawer-followup");
  await app.press("id:panel-close");
  await app.waitUntil(() => !app.shows("id:bottom-drawer"));

  // Tap 2: open Worker overlay on top of mounted Main thread; dragging left edge reveals opaque Main thread underneath.
  await app.press("id:worker-jump:reviewer");
  await app.waitFor("id:mobile-worker");
  await app.waitFor("text:thread:reviewer");
  expect(app.accessibility("id:mobile-worker >> id:thread-title")!.label).toBe("reviewer");
  for (const layer of ["mobile-detail", "mobile-worker"]) {
    expect([layer, Boolean(app.viewStyle(`id:${layer} >> id:ground`)!.backgroundColor), app.layout(`id:${layer} >> id:ground`)!.height]).toEqual([layer, true, app.layout("id:mobile-root")!.height]);
  }
  // The Worker page has no drawer: Core pushes only the Worker thread there.
  expect(app.shows("id:panel-toggle")).toBe(false);
  expect(app.texts()).toContain("Ship phone UI");

  await app.dragAndHold("id:worker-edge-probe", { x: 140 });
  await app.wait(60);
  const midWorker = await readOffsets(app);
  expect(midWorker.worker).toBeGreaterThan(80);
  expect(app.shows("id:mock-flow")).toBe(true);
  expect(app.viewStyle("id:mock-flow")!.effectiveOpacity).toBe(1);
  await app.drop();
  await app.wait(300);
  expect(app.shows("id:mobile-worker")).toBe(true);
  expect((await readOffsets(app)).worker).toBe(0);

  // Back button on Worker overlay animates it out cleanly back to Main.
  await app.press("id:mobile-worker >> id:thread-back");
  await app.waitUntil(() => !app.shows("id:mobile-worker"));
  expect(app.shows("id:mobile-detail")).toBe(true);

  // Back from Main closes Level 2 and invokes leave().
  await app.press("id:mobile-detail >> id:thread-back");
  await app.waitUntil(() => !app.shows("id:mobile-detail"));
  await app.waitFor("text:leaves:1 sends:0");
});

test("unsent drafts persist and in-flight sends stay locked across unmount/remount, clearing when the send settles", async () => {
  const app = await open("./MobileShell.fixture.tsx", IPHONE);
  await app.waitFor("id:session:m1:s1");

  // Type an unsent draft in session A, leave to Level 1, visit B, return to A.
  await app.press("id:session:m1:s1");
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "draft for A");
  await app.press("id:mobile-detail >> id:thread-back");
  await app.waitUntil(() => !app.shows("id:mobile-detail"));

  await app.press("id:session:m1:s2");
  await app.waitFor("id:composer-input");
  expect(app.value("id:composer-input")).toBe("");
  await app.type("id:composer-input", "draft for B");
  await app.press("id:mobile-detail >> id:thread-back");
  await app.waitUntil(() => !app.shows("id:mobile-detail"));

  // Reopen A -> hold send -> press Send -> leave & re-enter A -> Send must stay disabled; releasing send clears input once.
  await app.press("id:session:m1:s1");
  await app.waitFor("id:composer-input");
  expect(app.value("id:composer-input")).toBe("draft for A");
  await app.host.send("hold-send", true);
  await app.press("id:composer-send");
  await app.waitFor("text:main-session:s1 sends:1");
  expect(app.enabled("id:composer-send")).toBe(false);

  await app.press("id:mobile-detail >> id:thread-back");
  await app.waitUntil(() => !app.shows("id:mobile-detail"));
  await app.press("id:session:m1:s1");
  await app.waitFor("id:composer-input");
  expect(app.value("id:composer-input")).toBe("draft for A");
  expect(app.enabled("id:composer-send")).toBe(false);

  // Resolving the held send clears the remounted Composer input without a duplicate send.
  await app.host.send("release-send");
  await app.waitUntil(() => app.value("id:composer-input") === "");
  expect(app.shows("text:main-session:s1 sends:1")).toBe(true);
});

test("8 long Swarm worker roles stay single-row in portrait+keyboard and yield to composer in landscape+keyboard", async () => {
  // Portrait 390x844, top=59, keyboard=336: WorkerStrip stays a single horizontal row and Send/Stop stay above keyboard.
  const portrait = await open("./MobileShell.fixture.tsx", IPHONE);
  await portrait.waitFor("id:session:m1:s3");
  await portrait.press("id:session:m1:s3");
  await portrait.waitFor("id:worker-strip");
  await portrait.host.send("keyboard", 336);
  await portrait.wait(60);

  const strip = portrait.layout("id:worker-strip")!;
  const pSend = portrait.layout("id:composer-send")!;
  const pStop = portrait.layout("id:composer-stop")!;
  expect(strip.height).toBeLessThanOrEqual(44);
  expect(pSend.y + pSend.height).toBeLessThanOrEqual(IPHONE.height - 336);
  expect(pStop.y + pStop.height).toBeLessThanOrEqual(IPHONE.height - 336);
  expect(pSend.clipped).toBe(false);
  expect(pStop.clipped).toBe(false);

  // Landscape 844x390, top=0, keyboard=220: WorkerStrip yields so Composer Send/Stop stay strictly above y=170.
  const LANDSCAPE = { width: 844, height: 390, platform: "ios" as const, safeArea: { top: 0, bottom: 0, left: 0, right: 0 }, host: HOST };
  const land = await open("./MobileShell.fixture.tsx", LANDSCAPE);
  await land.waitFor("id:session:m1:s3");
  await land.press("id:session:m1:s3");
  await land.waitFor("id:composer-send");
  await land.host.send("keyboard", 220);
  await land.waitUntil(() => !land.shows("id:worker-strip"));

  const lSend = land.layout("id:composer-send")!;
  const lStop = land.layout("id:composer-stop")!;
  expect(lSend.y + lSend.height).toBeLessThanOrEqual(LANDSCAPE.height - 220);
  expect(lStop.y + lStop.height).toBeLessThanOrEqual(LANDSCAPE.height - 220);
  expect(lSend.clipped).toBe(false);
  expect(lStop.clipped).toBe(false);
});

test("320 pt narrow phone caps long folder name so ThreadHeader keeps session title visible", async () => {
  const NARROW = { width: 320, height: 640, platform: "ios" as const, safeArea: { top: 24, bottom: 16, left: 0, right: 0 }, host: HOST };
  const app = await open("./MobileShell.fixture.tsx", NARROW);
  await app.waitFor("id:session:m1:s2");
  await app.press("id:session:m1:s2");
  await app.waitFor("id:thread-title");

  const folder = app.layout("id:thread-folder")!;
  const title = app.layout("id:thread-title")!;
  expect(folder.width).toBeLessThanOrEqual(120);
  expect(title.width).toBeGreaterThanOrEqual(100);
  expect(title.clipped).toBe(false);
  expect(title.x + title.width).toBeLessThanOrEqual(NARROW.width - 12);
});

test("swiping Settings directory and Settings page continuously reveals underlying list and Settings heading mid-drag", async () => {
  const app = await open("./MobileShell.fixture.tsx", IPHONE);
  await app.waitFor("id:open-settings");

  await app.press("id:open-settings");
  await app.waitFor("id:mobile-settings-dir");
  await app.wait(300);

  await app.dragAndHold("id:dir-edge-probe", { x: 110 });
  await app.wait(60);
  expect((await readOffsets(app)).dir).toBeGreaterThan(60);
  expect(app.viewStyle("id:new-session")!.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:open-settings-title")!.effectiveOpacity).toBe(1);
  expect(app.shows("id:open-settings-title >> text:Settings")).toBe(true);
  await app.drop();
  await app.wait(300);
  expect(app.shows("id:mobile-settings-dir")).toBe(true);
  expect((await readOffsets(app)).dir).toBe(0);

  await app.press("id:settings-tab-connection");
  await app.waitFor("id:mobile-settings-page");
  await app.waitFor("id:page-edge-probe");
  await app.wait(300);
  await app.dragAndHold("id:page-edge-probe", { x: 110 });
  await app.wait(60);
  expect((await readOffsets(app)).page).toBeGreaterThan(60);
  expect(app.shows("id:settings-title >> text:Settings")).toBe(true);
  await app.drop();
  await app.wait(300);

  await app.drag("id:page-edge-probe", { x: 260 });
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  expect(app.shows("id:mobile-settings-dir")).toBe(true);
  await app.drag("id:dir-edge-probe", { x: 260 });
  await app.waitUntil(() => !app.shows("id:mobile-settings-dir"));
  expect(app.shows("id:session:m1:s1")).toBe(true);
});

test("Android predictive back tracks real AnimatedValue offsets and resets them to 0 across Settings page, Settings dir, and Worker", async () => {
  const app = await open("./MobileShell.fixture.tsx", ANDROID);
  await app.waitFor("id:open-settings");

  // 1. Settings page predictive back: moves to ~0.6 * width, then resets to 0 on commit.
  await app.press("id:open-settings");
  await app.waitFor("id:mobile-settings-dir");
  await app.press("id:settings-tab-connection");
  await app.waitFor("id:mobile-settings-page");
  await app.wait(250);

  await app.host.send("back", { kind: "progress", event: { phase: "start", progress: 0.1 } });
  await app.host.send("back", { kind: "progress", event: { phase: "move", progress: 0.6 } });
  expect(Math.round((await readOffsets(app)).page)).toBe(Math.round(ANDROID.width * 0.6));
  await app.host.send("back", { kind: "progress", event: { phase: "end", progress: 0.6 } });
  await app.host.send("back", { kind: "press" });
  await app.waitUntil(() => !app.shows("id:mobile-settings-page"));
  expect((await readOffsets(app)).page).toBe(0);

  // 2. Settings dir predictive back: moves to ~0.5 * width, reveals list, resets to 0 on commit and reopen.
  await app.host.send("back", { kind: "progress", event: { phase: "start", progress: 0.1 } });
  await app.host.send("back", { kind: "progress", event: { phase: "move", progress: 0.5 } });
  expect(Math.round((await readOffsets(app)).dir)).toBe(Math.round(ANDROID.width * 0.5));
  expect(app.viewStyle("id:new-session")!.effectiveOpacity).toBe(1);
  await app.host.send("back", { kind: "progress", event: { phase: "end", progress: 0.5 } });
  await app.host.send("back", { kind: "press" });
  await app.waitUntil(() => !app.shows("id:mobile-settings-dir"));
  expect((await readOffsets(app)).dir).toBe(0);

  await app.press("id:open-settings");
  await app.waitFor("id:mobile-settings-dir");
  await app.wait(250);
  expect((await readOffsets(app)).dir).toBe(0);
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:mobile-settings-dir"));

  // 3. Worker overlay predictive back: moves workerSwipe to ~0.6 * width, then resets both worker & detail to 0.
  await app.press("id:session:m1:s1");
  await app.waitFor("id:worker-jump:reviewer");
  await app.press("id:worker-jump:reviewer");
  await app.waitFor("id:mobile-worker");
  await app.host.send("back", { kind: "progress", event: { phase: "start", progress: 0.1 } });
  await app.host.send("back", { kind: "progress", event: { phase: "move", progress: 0.6 } });
  expect(Math.round((await readOffsets(app)).worker)).toBe(Math.round(ANDROID.width * 0.6));
  await app.host.send("back", { kind: "progress", event: { phase: "end", progress: 0.6 } });
  await app.host.send("back", { kind: "press" });
  await app.waitUntil(() => !app.shows("id:mobile-worker"));
  const afterWorker = await readOffsets(app);
  expect(afterWorker.worker).toBe(0);
  expect(afterWorker.detail).toBe(0);
});

test("cancelling predictive back mid-animateOut restores interactivity and opacity under normal and reduced motion", async () => {
  for (const reducedMotion of [false, true]) {
    const app = await open("./MobileShell.fixture.tsx", { ...ANDROID, clock: {}, reducedMotion });
    await app.waitFor("id:session:m1:s1");
    app.clock!.pause();

    await app.press("id:session:m1:s1");
    await app.clock!.runFor(600);
    expect(app.shows("id:mobile-detail")).toBe(true);

    // Start back exit animation, then interrupt it with a cancelled predictive back gesture.
    await app.press("id:mobile-detail >> id:thread-back");
    await app.clock!.runFor(40);
    await app.host.send("back", { kind: "progress", event: { phase: "start", progress: 0.1 } });
    await app.host.send("back", { kind: "progress", event: { phase: "move", progress: 0.3 } });
    await app.host.send("back", { kind: "progress", event: { phase: "cancel", progress: 0.3 } });
    await app.clock!.runFor(600);

    // Detail stays visible, opaque, interactive (not locked by stale closing=true), and next back press pops cleanly.
    expect(app.shows("id:mobile-detail")).toBe(true);
    expect(app.viewStyle("id:mobile-detail")!.effectiveOpacity).toBe(1);
    await app.type("id:composer-input", "still interactive");
    expect(app.value("id:composer-input")).toBe("still interactive");

    await app.press("id:mobile-detail >> id:thread-back");
    await app.clock!.runFor(700);
    expect(app.shows("id:mobile-detail")).toBe(false);
  }
});

for (const reducedMotion of [false, true]) {
  for (const cancel of [false, true]) {
    test(`predictive back${cancel ? " started and cancelled" : ""} once the content has left brings the background back before the content${reducedMotion ? " under reduced motion" : ""} (T77 (2))`, async () => {
      const app = await open("./MobileShell.fixture.tsx", { ...ANDROID, clock: {}, reducedMotion });
      await app.waitFor("id:session:m1:s1");
      app.clock!.pause();
      await app.press("id:session:m1:s1");
      await app.clock!.runFor(600);
      await app.press("id:mobile-detail >> id:thread-back");
      let o = await readOffsets(app);
      for (let i = 0; i < 60 && !(o.detailShown === 0 && o.detailCover < 1); i++) {
        await app.clock!.runFor(8);
        o = await readOffsets(app);
      }
      expect([o.detailShown, o.detailCover < 1]).toEqual([0, true]);
      await app.host.send("back", { kind: "progress", event: { phase: "start", progress: 0.05 } });
      if (cancel) await app.host.send("back", { kind: "progress", event: { phase: "cancel", progress: 0.05 } });
      for (let i = 0; i < 80 && !(o.detailShown === 1 && o.detailCover === 1); i++) {
        await app.clock!.runFor(8);
        o = await readOffsets(app);
        if (o.detailCover < 1) expect(o.detailShown).toBe(0);
      }
      expect([o.detailShown, o.detailCover]).toEqual([1, 1]);
    });
  }
}

test("left-edge swipe tracks real 1:1 AnimatedValue displacement, springs back on short slow drag, pops on far drag, and ignores mid-screen drags", async () => {
  const app = await open("./MobileShell.fixture.tsx", IPHONE);
  await app.waitFor("id:session:m1:s1");
  await app.press("id:session:m1:s1");
  await app.waitFor("id:mobile-detail");
  await app.waitFor("id:detail-edge-probe");

  // Dragging from middle of screen (not the left edge) must not displace or pop the screen.
  await app.drag("id:mock-flow", { x: 240 });
  await app.wait(200);
  expect(app.shows("id:mobile-detail")).toBe(true);
  expect((await readOffsets(app)).detail).toBe(0);

  // Short slow drag from left edge tracks 1:1 displacement while held and springs back to 0 on release.
  await app.dragAndHold("id:detail-edge-probe", { x: 80 });
  await app.wait(120);
  expect((await readOffsets(app)).detail).toBeGreaterThan(50);
  expect(app.shows("id:mobile-detail")).toBe(true);
  // The strip of the list the drag uncovers takes no press.
  const uncovered = { position: { x: 20, y: 10 } };
  expect(await app.press("id:session:m1:s1", uncovered).then(() => "pressed", () => "takes none")).toBe("takes none");
  await app.drop();
  await app.wait(250);
  expect(app.shows("id:mobile-detail")).toBe(true);
  expect((await readOffsets(app)).detail).toBe(0);

  // Far drag from left edge pops Level 2 back to Level 1 and calls leave().
  await app.drag("id:detail-edge-probe", { x: 260 });
  await app.waitUntil(() => !app.shows("id:mobile-detail"));
  await app.waitFor("text:leaves:1 sends:0");
});

test("a connection prompt opens the Settings page with the same fade as a directory row (T77 (3))", async () => {
  const app = await open("./MobileShell.fixture.tsx", { ...IPHONE, clock: {} });
  await app.waitFor("id:new-session");
  app.clock!.pause();
  await app.host.send("open-connection", true);
  for (let i = 0; i < 30 && !app.shows("id:mobile-settings-page"); i++) await app.clock!.runFor(16);
  expect(app.shows("id:mobile-settings-page")).toBe(true);
  expect((await readOffsets(app)).pageShown).toBeLessThan(1);
  await app.clock!.runFor(400);
  expect((await readOffsets(app)).pageShown).toBe(1);
});

test("folder + button opens draft Level 2 without BottomDrawer and reduced motion cross-fades cleanly", async () => {
  const app = await open("./MobileShell.fixture.tsx", { ...IPHONE, clock: {}, reducedMotion: true });
  await app.waitFor("id:folder:m1:/work/ely:new");
  app.clock!.pause();

  // The page's background fades over the list first, then its content fades in, so old and new content never show together (T77 (2), T138 T40).
  await app.press("id:folder:m1:/work/ely:new");
  await app.clock!.runFor(30);
  const entering = await readOffsets(app);
  expect([entering.detailCover < 1, entering.detailShown]).toEqual([true, 0]);
  await app.clock!.runFor(60);
  const covered = await readOffsets(app);
  expect([covered.detailCover, covered.detailShown < 1]).toEqual([1, true]);
  await app.clock!.runFor(110);
  expect((await readOffsets(app)).detailShown).toBe(1);
  expect(app.shows("id:mobile-detail")).toBe(true);
  expect(app.shows("id:panel-toggle")).toBe(false);
  expect(app.accessibility("id:thread-title")!.label).toBe("New session");

  // Back fades the content out, then the page's background, so the list shows only once the draft is gone (T77 (2)).
  await app.press("id:mobile-detail >> id:thread-back");
  await app.clock!.runFor(60);
  const leaving = await readOffsets(app);
  expect(leaving.detailCover).toBe(1);
  expect(leaving.detailShown).toBeLessThan(1);
  await app.clock!.runFor(130);
  expect(app.shows("id:mobile-detail")).toBe(true);
  const uncovering = await readOffsets(app);
  expect([uncovering.detailShown, uncovering.detailCover < 1]).toEqual([0, true]);
  await app.clock!.runFor(150);
  expect(app.shows("id:mobile-detail")).toBe(false);
});

test("MobileShell draft with real 312pt keyboard on 320x640 phone keeps Extra High, Goal, Swarm, and Send reachable above keyboard", async () => {
  const NARROW = { width: 320, height: 640, platform: "ios" as const, safeArea: { top: 24, bottom: 16, left: 0, right: 0 }, host: HOST };
  const app = await open("./MobileShell.fixture.tsx", NARROW);
  await app.waitFor("id:new-session");
  await app.host.send("draft-level-mode", true);
  await app.press("id:new-session");
  await openSetup(app);
  await app.waitFor("id:composer-level");

  await openSetup(app);
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:2");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:Extra High")).toBe(true);

  await app.type("id:composer-input", "line one\nline two\nline three");
  await app.host.send("keyboard", 312);
  await app.wait(60);

  await reachable(app, ["composer-setup", "composer-goal", "composer-swarm", "composer-send"], { width: 320, height: 640, top: 24 }, 312);
});

type Screen = { width: number; height: number; top: number };
const phone = (screen: Screen) => ({ width: screen.width, height: screen.height, platform: "ios" as const, safeArea: { top: screen.top, bottom: 0, left: 0, right: 0 }, host: HOST });
const LANDSCAPE_KB = [{ width: 844, height: 390, top: 0 }, 220] as const;

/** Asserts each control is whole, under the thread header, inside the screen and above the keyboard; a picker may first be scrolled into view. */
async function reachable(app: App, ids: string[], screen: Screen, keyboard: number) {
  const header = app.layout("id:thread-header")!;
  for (const id of ids) {
    let box = app.layout(`id:${id}`)!;
    if (box.clipped && app.shows("id:composer-pickers")) {
      const row = app.layout("id:composer-pickers")!;
      await app.scroll("id:composer-pickers", box.x < row.x ? box.x - row.x : box.x + box.width - (row.x + row.width));
      await app.wait(30);
      box = app.layout(`id:${id}`)!;
    }
    expect([id, box.clipped]).toEqual([id, false]);
    expect([id, box.y >= header.y + header.height]).toEqual([id, true]);
    expect(box.y + box.height).toBeLessThanOrEqual(screen.height - keyboard);
    expect(box.x + box.width).toBeLessThanOrEqual(screen.width);
  }
}

/** Asserts what `id` names shows at least a line inside the `scroll` holding it, under the header and above the keyboard. */
function inView(app: App, id: string, scroll: string, screen: Screen, keyboard: number) {
  const box = app.layout(`id:${id}`)!;
  const view = app.layout(`id:${scroll}`)!;
  const header = app.layout("id:thread-header")!;
  const top = Math.max(box.y, view.y, header.y + header.height);
  const bottom = Math.min(box.y + box.height, view.y + view.height, screen.height - keyboard);
  expect([id, bottom - top >= 16]).toEqual([id, true]);
}

async function running(screen: Screen) {
  const app = await open("./MobileShell.fixture.tsx", phone(screen));
  await app.waitFor("id:session:m1:s3");
  await app.press("id:session:m1:s3");
  await app.waitFor("id:composer-input");
  return app;
}

for (const [screen, keyboard] of [
  [{ width: 320, height: 640, top: 24 }, 312],
  [{ width: 320, height: 640, top: 24 }, 336],
  [{ width: 320, height: 568, top: 20 }, 288],
  LANDSCAPE_KB,
] as const) {
  test(`at ${screen.width}x${screen.height} with a ${keyboard} pt keyboard, ten input lines, ten queued messages and an error leave Send, Stop, the input and every picker reachable above the keyboard (V85)`, async () => {
    const app = await running(screen);
    await app.host.send("queue", 10);
    await app.host.send("error", "Could not send: the session is busy");
    await app.type("id:composer-input", Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n"));
    await app.host.send("keyboard", keyboard);
    await app.wait(60);
    expect(app.layout("id:composer-input")!.height).toBeGreaterThanOrEqual(16);
    // A compact composer gives its one extra slot to the error: the queue folds to a count in the input row and the pickers make way (V85).
    expect([app.shows("id:queue"), app.accessibility("id:composer-queue-count")?.label, app.shows("id:composer-setup")]).toEqual([false, "Queued (10)", false]);
    await reachable(app, ["composer-send", "composer-stop", "composer-input", "composer-error", "composer-queue-count"], screen, keyboard);
    await app.host.send("error", null);
    await app.waitFor("id:composer-setup");
    await reachable(app, ["composer-send", "composer-stop", "composer-input", "composer-queue-count", "composer-setup", "composer-goal", "composer-swarm"], screen, keyboard);
  });
}

test("landscape with the keyboard up: an @ menu shows a row with the input and Send under the header (T84 (2))", async () => {
  const [screen, keyboard] = LANDSCAPE_KB;
  const app = await running(screen);
  await app.host.send("keyboard", keyboard);
  await app.wait(60);
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/m0.rs");
  inView(app, "suggest:src/m0.rs", "composer-suggest-rows", screen, keyboard);
  await reachable(app, ["composer-input", "composer-send", "composer-stop"], screen, keyboard);
});

test("landscape: a queued message being edited when the keyboard comes up stays in view with the input and Send (T83 (1))", async () => {
  const [screen, keyboard] = LANDSCAPE_KB;
  const app = await running(screen);
  await app.host.send("queue", 10);
  await app.waitFor("id:queue-edit:q3");
  await app.press("id:queue-edit:q3");
  await app.waitFor("id:queue-input:q3");
  await app.host.send("keyboard", keyboard);
  await app.wait(60);
  expect(app.shows("id:queue-item:q0")).toBe(false);
  inView(app, "queue-input:q3", "queue-list", screen, keyboard);
  await reachable(app, ["composer-input", "composer-send", "composer-stop"], screen, keyboard);
});

for (const [screen, keyboard] of [[{ width: 320, height: 568, top: 20 }, 288], LANDSCAPE_KB] as const) {
  for (let bits = 0; bits < 32; bits++) {
    const [queue, editing, error, menu, ask] = [0, 1, 2, 3, 4].map((i) => Boolean(bits & (1 << i)));
    if (editing && !queue) continue;
    const parts = Object.entries({ queue, editing, error, menu, ask }).filter(([, on]) => on).map(([k]) => k);
    test(`one extra slot at ${screen.width}x${screen.height} with the keyboard up and ${parts.join(", ") || "nothing else"}: the input row keeps its keys and the slot goes to the first part by priority (V85)`, async () => {
      const app = await running(screen);
      if (queue) await app.host.send("queue", 10);
      if (editing) {
        await app.press("id:queue-edit:q3");
        await app.waitFor("id:queue-input:q3");
      }
      if (error) await app.host.send("error", "Could not send: the session is busy");
      await app.host.send("keyboard", keyboard);
      await app.wait(60);
      if (menu) {
        await app.type("id:composer-input", "@m");
        await app.waitFor("id:suggest:src/m0.rs");
      }
      if (ask) {
        await app.host.send("ask", true);
        await app.waitFor("id:approval");
        await reachable(app, ["approval-option:y", "approval-stop", ...(queue ? ["composer-queue-count"] : [])], screen, keyboard);
        expect([app.shows("id:composer-input"), app.shows("id:queue"), app.shows("id:composer-error")]).toEqual([false, false, false]);
        return;
      }
      const owner = menu ? "menu" : editing ? "queue" : error ? "error" : "pickers";
      await reachable(app, ["composer-input", "composer-send", "composer-stop", ...(queue && owner !== "queue" ? ["composer-queue-count"] : [])], screen, keyboard);
      if (owner === "menu") inView(app, "suggest:src/m0.rs", "composer-suggest-rows", screen, keyboard);
      if (owner === "queue") inView(app, "queue-input:q3", "queue-list", screen, keyboard);
      if (owner === "error") await reachable(app, ["composer-error"], screen, keyboard);
      if (owner === "pickers") await reachable(app, ["composer-setup", "composer-goal", "composer-swarm"], screen, keyboard);
      expect([app.shows("id:queue"), app.shows("id:composer-error"), app.shows("id:composer-setup")]).toEqual([owner === "queue", owner === "error", owner === "pickers"]);
    });
  }
}

test("landscape with the keyboard up: an approval keeps the queue's count in view (T83)", async () => {
  const [screen, keyboard] = LANDSCAPE_KB;
  const app = await running(screen);
  await app.host.send("queue", 10);
  await app.host.send("keyboard", keyboard);
  await app.wait(60);
  await app.host.send("ask", true);
  await app.waitFor("id:approval");
  await reachable(app, ["composer-queue-count", "approval-option:y", "approval-stop"], screen, keyboard);
  expect(app.accessibility("id:composer-queue-count")!.label).toBe("Queued (10)");
});

test("on a 320x568 phone with a 288 pt keyboard a long Swarm draft keeps every picker reachable in one row and Send above the keyboard (T58 (2))", async () => {
  const screen = { width: 320, height: 568, top: 20 };
  const app = await open("./MobileShell.fixture.tsx", phone(screen));
  await app.waitFor("id:new-session");
  await app.host.send("draft-level-mode", true);
  await app.host.send("long-draft");
  await app.press("id:new-session");
  await openSetup(app);
  await app.waitFor("id:composer-level");
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:2");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await app.press("id:composer-swarm");
  await app.waitFor("id:composer-workflow");
  await app.type("id:composer-input", "plan the migration");
  await app.host.send("keyboard", 288);
  await app.wait(60);
  expect(app.layout("id:composer-pickers")!.height).toBeLessThanOrEqual(36);
  await reachable(app, ["composer-send", "new-machine", "new-dir", "composer-setup", "composer-workflow", "composer-goal", "composer-swarm"], screen, 288);
});

test("acceptance 23: landscape phone (812x375) with closed keyboard keeps WorkerStrip visible so any Worker is <= 2 taps away, and hides it only while keyboard is open", async () => {
  const LANDSCAPE = { width: 812, height: 375, platform: "ios" as const, safeArea: { top: 0, bottom: 21, left: 44, right: 44 }, host: HOST };
  const app = await open("./MobileShell.fixture.tsx", LANDSCAPE);
  await app.waitFor("id:session:m1:s1");

  // Tap 1: open Swarm session. WorkerStrip stays visible because keyboard is closed.
  await app.press("id:session:m1:s1");
  await app.waitFor("id:mobile-detail");
  await app.waitFor("id:worker-strip");
  await app.waitFor("id:worker-jump:reviewer");

  // Keyboard open on tight landscape height hides WorkerStrip to leave room for Composer, then closing keyboard restores it.
  await app.host.send("keyboard", 180);
  await app.waitUntil(() => !app.shows("id:worker-strip"));
  await app.host.send("keyboard", 0);
  await app.waitFor("id:worker-strip");

  // Tap 2: jump directly into reviewer thread (<= 2 taps from app launch).
  await app.press("id:worker-jump:reviewer");
  await app.waitFor("id:mobile-worker");
  expect(app.accessibility("id:mobile-worker >> id:thread-title")!.label).toBe("reviewer");
});

test("a 568x320 landscape phone scrolls the Settings directory to its last page (T132)", async () => {
  const app = await open("./MobileShell.fixture.tsx", { width: 568, height: 320, platform: "ios", safeArea: { top: 0, bottom: 21, left: 44, right: 44 }, host: HOST });
  await app.waitFor("id:open-settings");
  await app.press("id:open-settings");
  await app.waitFor("id:mobile-settings-dir");
  await app.wait(300);
  for (let i = 0; i < 10 && app.layout("id:settings-tab-general")!.y + app.layout("id:settings-tab-general")!.height > 320 - 21; i++) await app.scroll("id:mobile-settings-scroll", 200);
  expect(app.layout("id:settings-tab-general")!.y + app.layout("id:settings-tab-general")!.height).toBeLessThanOrEqual(320 - 21);
  await app.press("id:settings-tab-general");
  await app.waitFor("id:mobile-settings-page");
});

test("T139a T124⑥: landscape with the keyboard up and an approval filling the composer, the panel toggle hides rather than sit over the header or the card, and comes back after", async () => {
  const [screen, keyboard] = LANDSCAPE_KB;
  const app = await running(screen);
  await app.host.send("keyboard", keyboard);
  await app.host.send("ask", true);
  await app.waitFor("id:approval");
  await app.wait(60);
  const header = app.layout("id:thread-header")!;
  const card = app.layout("id:approval")!;
  const fab = app.layout("id:panel-toggle");
  if (fab && !fab.hidden) expect([fab.y >= header.y + header.height, fab.y + fab.height <= card.y]).toEqual([true, true]);
  await app.host.send("ask", false);
  await app.host.send("keyboard", null);
  await app.waitFor("id:composer-input");
  await app.wait(60);
  const back = app.layout("id:panel-toggle")!;
  expect([back.hidden, back.y >= app.layout("id:thread-header")!.y]).toEqual([false, true]);
});

test("T139a T124⑦: under reduced motion a predictive back on the Settings directory started and cancelled fades its content only; the background, which the layer's cover drives, stays whole", async () => {
  const app = await open("./MobileShell.fixture.tsx", { ...ANDROID, clock: {}, reducedMotion: true });
  await app.waitFor("id:open-settings");
  await app.press("id:open-settings");
  await app.waitFor("id:mobile-settings-dir");
  await app.clock!.runFor(600);
  app.clock!.pause();
  await app.host.send("back", { kind: "progress", event: { phase: "start", progress: 0.1 } });
  await app.host.send("back", { kind: "progress", event: { phase: "cancel", progress: 0.1 } });
  let faded = false;
  let o = await readOffsets(app);
  for (let i = 0; i < 40 && !(faded && o.dirShown === 1); i++) {
    await app.clock!.runFor(8);
    o = await readOffsets(app);
    if (o.dirShown < 1) faded = true;
    expect([i, o.dirCover]).toEqual([i, 1]);
  }
  expect([faded, o.dirShown, o.dir]).toEqual([true, 1, 0]);
});

// An 8-bit RGB or RGBA PNG as rows of pixels, for the one test that reads a screenshot's pixels; it yields so no call runs long.
const pixels = async (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const [width, height, depth, color] = [view.getUint32(16), view.getUint32(20), png[24], png[25]];
  if (depth !== 8 || (color !== 2 && color !== 6) || png[28] !== 0) throw new Error(`unread PNG: depth ${depth} color ${color} interlace ${png[28]}`);
  const parts: Uint8Array[] = [];
  for (let at = 8; at < png.length; ) {
    const size = view.getUint32(at);
    if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === "IDAT") parts.push(png.subarray(at + 8, at + 8 + size));
    at += size + 12;
  }
  const data = new Uint8Array(inflateSync(Buffer.concat(parts)));
  const bpp = color === 6 ? 4 : 3;
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    if (y % 16 === 0) await new Promise((r) => setTimeout(r, 0));
    const kind = data[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const raw = data[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][kind];
      out[y * stride + x] = (raw + pred) & 255;
    }
  }
  return { width, height, gray: (x: number, y: number) => out[y * stride + x * bpp] + out[y * stride + x * bpp + 1] + out[y * stride + x * bpp + 2] };
};

test("T163: a finger drag inside a long prompt scrolls its text and does not take the page back", async () => {
  const unsupported = (e: unknown) => ((e as { code?: string }).code === "ERR_NSH_TEST_UNSUPPORTED" ? null : Promise.reject(e));
  const sized = await open("./MobileShell.fixture.tsx", IPHONE).catch(unsupported);
  const app = sized ?? (await open("./MobileShell.fixture.tsx"));
  await app.waitFor("id:session:m1:s1");
  await app.press("id:session:m1:s1");
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n"));
  const box = app.layout("id:composer-input")!;
  const before = sized ? null : await pixels(await app.screenshot());
  await app.drag("id:composer-input", { x: 0, y: 250 });
  const after = sized ? null : await pixels(await app.screenshot());
  expect(app.shows("id:mobile-detail")).toBe(true);
  expect(app.value("id:composer-input")!.endsWith("line 16")).toBe(true);
  const moved = app.layout("id:composer-input")!;
  expect([moved.x, moved.y, moved.width, moved.height]).toEqual([box.x, box.y, box.width, box.height]);
  if (!before || !after) return;
  // Only a device draws: inside the input, the picture after the drag is the one before it moved down by some rows.
  const root = app.layout("id:mobile-root")!;
  const scale = before.width / root.width;
  const top = Math.round(before.height - root.height * scale + box.y * scale);
  const [left, width, height] = [Math.round(box.x * scale), Math.floor(box.width * scale), Math.floor(box.height * scale)];
  const crop = (img: { gray: (x: number, y: number) => number }) => Array.from({ length: height }, (_, y) => Int16Array.from({ length: width }, (_, x) => img.gray(left + x, top + y)));
  const [was, now] = [crop(before), crop(after)];
  const differs = (shift: number) => {
    let n = 0;
    for (let y = shift; y < height; y++) for (let x = 0; x < width; x++) if (Math.abs(now[y][x] - was[y - shift][x]) > 48) n++;
    return n / (width * (height - shift));
  };
  const still = differs(0);
  let best = 1;
  for (let shift = 1; shift <= height / 2; shift++) {
    await new Promise((r) => setTimeout(r, 0));
    best = Math.min(best, differs(shift));
  }
  console.log(`T163 pixels: unshifted ${still}, best shift ${best}`);
  expect(still).toBeGreaterThan(0.005);
  expect(best).toBeLessThan(still / 2);
}, 240_000);

test("T207: a Settings page on its way back takes no press, and the panel toggle leaves with the conversation instead of staying over the list", async () => {
  for (const reducedMotion of [false, true]) {
    const app = await open("./MobileShell.fixture.tsx", { ...IPHONE, clock: {}, reducedMotion });
    await app.waitFor("id:open-settings");
    app.clock!.pause();
    await app.press("id:open-settings");
    await app.clock!.runFor(600);
    await app.press("id:settings-tab-connection");
    await app.clock!.runFor(600);
    await app.press("id:mock-connect");
    expect(app.shows("text:connects:1")).toBe(true);
    await app.press("id:settings-page-back");
    await app.clock!.runFor(20);
    expect(app.shows("id:mobile-settings-page")).toBe(true);
    await expect(app.press("id:mock-connect")).rejects.toThrow();
    await app.clock!.runFor(600);
    expect(app.shows("id:mobile-settings-page")).toBe(false);
    await app.press("id:settings-close");
    await app.clock!.runFor(600);

    await app.press("id:session:m1:s1");
    await app.clock!.runFor(600);
    expect(app.shows("id:panel-toggle")).toBe(true);
    await app.press("id:mobile-detail >> id:thread-back");
    await app.clock!.runFor(20);
    expect([app.shows("id:mobile-detail"), app.shows("id:panel-toggle")]).toEqual([true, false]);
    await app.clock!.runFor(600);
    expect(app.shows("id:mobile-detail")).toBe(false);
  }
});
