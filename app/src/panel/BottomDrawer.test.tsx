import { expect, open, test } from "nsh/test";
import { drawerGeometry, FAB_SIZE, PANEL_MARGIN } from "./model";

const PHONE = {
  width: 390,
  height: 844,
  platform: "ios" as const,
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
};

test("FAB opens bottom drawer at half height, respects safe areas, switches tabs, expands, and closes via backdrop and close button", async () => {
  const app = await open("./BottomDrawer.fixture.tsx", PHONE);
  await app.waitFor("id:panel-toggle");

  // Collapsed FAB sits at bottom-right above composer and does not block background taps.
  const fab = app.layout("id:panel-toggle")!;
  expect(fab.width).toBe(FAB_SIZE);
  expect(fab.height).toBe(FAB_SIZE);
  expect(fab.x + fab.width).toBe(PHONE.width - PANEL_MARGIN);
  expect(PHONE.height - (fab.y + fab.height)).toBe(120);
  expect(app.shows("id:bottom-drawer")).toBe(false);

  await app.press("id:bg-action");
  await app.waitFor("text:bg-clicks:1");

  // Tapping FAB opens drawer to half detent on the first tab (Changes); the four tabs match the desktop dock's.
  await app.press("id:panel-toggle");
  await app.waitFor("id:bottom-drawer");
  await app.waitFor("text:drawer-open:true");
  expect(app.shows("id:slot-changes")).toBe(true);
  expect(["changes", "files", "workers", "followup"].map((m) => app.accessibility(`id:panel-tab-${m}`)!.selected)).toEqual([true, false, false, false]);
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:slot-followup");
  expect(app.shows("id:slot-files")).toBe(false);
  expect(app.accessibility("id:panel-tab-followup")!.selected).toBe(true);

  const g = drawerGeometry(PHONE.height, PHONE.safeArea.top, PHONE.safeArea.bottom);
  const halfBody = app.layout("id:panel-body")!;
  const halfInput = app.layout("id:slot-followup-bottom")!;
  // Body fits half detent and keeps bottom input strictly clear of the 34 pt bottom safe area.
  expect(halfBody.height).toBeLessThan(g.halfHeight);
  expect(halfInput.y + halfInput.height).toBeLessThanOrEqual(halfBody.y + halfBody.height - PHONE.safeArea.bottom);

  // Switch to Files tab and back.
  await app.press("id:panel-tab-files");
  await app.waitFor("id:slot-files");
  expect(app.shows("id:slot-followup")).toBe(false);
  expect(app.accessibility("id:panel-tab-files")!.selected).toBe(true);

  // Expand button grows body to expanded detent while staying strictly below top safe area.
  await app.press("id:panel-size");
  await app.waitUntil(() => app.layout("id:panel-body")!.height > halfBody.height + 100);
  const expandedSheet = app.layout("id:bottom-drawer")!;
  expect(expandedSheet.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);

  // Tapping exposed backdrop above sheet closes drawer and restores FAB.
  await app.press("id:drawer-backdrop", { position: { x: 20, y: 20 } });
  await app.waitUntil(() => !app.shows("id:bottom-drawer"));
  await app.waitFor("text:drawer-open:false");
  expect(app.accessibility("id:panel-toggle")!.expanded).toBe(false);

  // Reopen preserves last selected tab (Files) and close button dismisses cleanly.
  await app.press("id:panel-toggle");
  await app.waitFor("id:bottom-drawer");
  expect(app.shows("id:slot-files")).toBe(true);
  await app.press("id:panel-close");
  await app.waitUntil(() => !app.shows("id:bottom-drawer"));
});

test("T190: the drawer has a Workers tab only with Workers; losing them on it opens Changes, and a first Worker does not take the open tab", async () => {
  const app = await open("./BottomDrawer.fixture.tsx", { ...PHONE, host: {} });
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.press("id:panel-tab-workers");
  await app.waitFor("id:slot-workers");
  const four = app.layout("id:panel-tab-changes")!.width;

  await app.host.send("workers", false);
  await app.waitFor("id:slot-changes");
  expect(app.shows("id:panel-tab-workers")).toBe(false);
  expect(app.accessibility("id:panel-tab-changes")!.selected).toBe(true);
  expect(app.layout("id:panel-tab-changes")!.width).toBeGreaterThan(four);

  await app.host.send("workers", true);
  await app.waitFor("id:panel-tab-workers");
  expect(app.shows("id:slot-changes")).toBe(true);
  expect(app.accessibility("id:panel-tab-changes")!.selected).toBe(true);
});

test("focusing real follow-up Input lifts bottom drawer above the soft keyboard so input and send stay visible", async () => {
  const app = await open("./BottomDrawer.fixture.tsx", { ...PHONE, host: {} });
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:slot-followup-input");

  // Focus and type in the real Input, then simulate a 336 pt iOS soft keyboard.
  await app.type("id:slot-followup-input", "what changed?");
  await app.host.send("keyboard", 336);
  await app.waitFor("text:kb:336");

  const visibleBottom = PHONE.height - 336;
  const body = app.layout("id:panel-body")!;
  const input = app.layout("id:slot-followup-input")!;
  const send = app.layout("id:slot-followup-send")!;
  const drawer = app.layout("id:bottom-drawer")!;
  expect(drawer.y).toBeGreaterThanOrEqual(PHONE.safeArea.top);
  expect(body.y + body.height).toBeLessThanOrEqual(visibleBottom);
  expect(input.y + input.height).toBeLessThanOrEqual(visibleBottom);
  expect(send.y + send.height).toBeLessThanOrEqual(visibleBottom);
  expect(input.clipped).toBe(false);
  expect(send.clipped).toBe(false);

  // Send button remains directly pressable above the keyboard.
  await app.press("id:slot-followup-send");
  expect(app.value("id:slot-followup-input")).toBe("");

  // Dismissing the keyboard restores the half detent over the bottom safe area.
  await app.host.send("keyboard", 0);
  await app.waitFor("text:kb:0");
  const restoredBody = app.layout("id:panel-body")!;
  expect(restoredBody.y + restoredBody.height).toBeGreaterThan(visibleBottom);
});

test("a closing drawer swallows taps until it is gone, so none reaches the screen under its fade (T77 (1))", async () => {
  const app = await open("./BottomDrawer.fixture.tsx", { ...PHONE, clock: {} });
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("text:drawer-open:true");
  await app.waitUntil(() => app.shows("id:panel-body"));
  app.clock!.pause();
  await app.press("id:drawer-backdrop", { position: { x: 20, y: 20 } });
  await app.clock!.runFor(30);
  expect(app.shows("id:drawer-layer")).toBe(true);
  await expect(app.press("id:bg-action")).rejects.toThrow("covered");
  expect(app.shows("text:bg-clicks:0")).toBe(true);
  await app.clock!.runFor(1000);
  app.clock!.resume();
  await app.waitUntil(() => !app.shows("id:drawer-layer"));
  await app.press("id:bg-action");
  await app.waitFor("text:bg-clicks:1");
});

test("landscape 844x390 with 220 pt keyboard keeps drawer top inside screen and input/close controls unclipped", async () => {
  const LANDSCAPE = { width: 844, height: 390, platform: "ios" as const, safeArea: { top: 0, bottom: 0, left: 0, right: 0 }, host: {} };
  const app = await open("./BottomDrawer.fixture.tsx", LANDSCAPE);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.press("id:panel-tab-followup");
  await app.waitFor("id:slot-followup-input");

  await app.host.send("keyboard", 220);
  await app.waitFor("text:kb:220");

  const visibleBottom = LANDSCAPE.height - 220;
  const drawer = app.layout("id:bottom-drawer")!;
  const close = app.layout("id:panel-close")!;
  const body = app.layout("id:panel-body")!;
  const input = app.layout("id:slot-followup-input")!;
  const send = app.layout("id:slot-followup-send")!;
  expect(drawer.y).toBeGreaterThanOrEqual(0);
  expect(close.y).toBeGreaterThanOrEqual(0);
  expect(close.clipped).toBe(false);
  expect(body.y + body.height).toBeLessThanOrEqual(visibleBottom);
  expect(input.y + input.height).toBeLessThanOrEqual(visibleBottom);
  expect(send.y + send.height).toBeLessThanOrEqual(visibleBottom);

  // Expanding under tight landscape keeps top edge >= 0 and close button pressable.
  await app.press("id:panel-size");
  expect(app.layout("id:bottom-drawer")!.y).toBeGreaterThanOrEqual(0);
  expect(app.layout("id:panel-close")!.clipped).toBe(false);
  await app.press("id:panel-close");
  await app.waitUntil(() => !app.shows("id:bottom-drawer"));
});

test("320 pt narrow phone keeps drawer tabs, size button, and close button unclipped inside safe areas", async () => {
  const NARROW = { width: 320, height: 640, platform: "ios" as const, safeArea: { top: 24, bottom: 16, left: 0, right: 0 } };
  const app = await open("./BottomDrawer.fixture.tsx", NARROW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-close");

  const tabs = app.layout("id:panel-tabs")!;
  const size = app.layout("id:panel-size")!;
  const close = app.layout("id:panel-close")!;
  expect(tabs.x).toBeGreaterThanOrEqual(20);
  expect(tabs.x + tabs.width).toBeLessThanOrEqual(size.x);
  expect(size.x + size.width).toBeLessThanOrEqual(close.x);
  expect(close.x + close.width).toBeLessThanOrEqual(NARROW.width - 20);
  expect(close.clipped).toBe(false);
  expect(size.clipped).toBe(false);

  await app.press("id:panel-close");
  await app.waitUntil(() => !app.shows("id:bottom-drawer"));
});

test("dragging drawer handle up expands, short slow drag stays half, and downward drag closes", async () => {
  const app = await open("./BottomDrawer.fixture.tsx", PHONE);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:bottom-drawer");
  const halfBodyH = app.layout("id:panel-body")!.height;

  // Dragging handle upward expands from half to expanded.
  await app.drag("id:drawer-handle", { y: -220 });
  await app.waitUntil(() => app.layout("id:panel-body")!.height > halfBodyH + 100);

  // Dragging down to middle snaps to half.
  await app.drag("id:drawer-handle", { y: 240 });
  await app.waitUntil(() => app.layout("id:panel-body")!.height === halfBodyH);
  expect(app.shows("id:bottom-drawer")).toBe(true);

  // Short slow drag down (40 pt with pause before drop) stays at half.
  await app.dragAndHold("id:drawer-handle", { y: 40 });
  await app.wait(120);
  await app.drop();
  await app.wait(250);
  expect(app.shows("id:bottom-drawer")).toBe(true);
  expect(app.layout("id:panel-body")!.height).toBe(halfBodyH);

  // Dragging down past close threshold dismisses the drawer.
  await app.drag("id:drawer-handle", { y: 340 });
  await app.waitUntil(() => !app.shows("id:bottom-drawer"));
});

test("reduced motion swaps height only at cross-fade midpoint, handles 75 ms double-tap reversal, and keeps height during close fade-out", async () => {
  const app = await open("./BottomDrawer.fixture.tsx", { ...PHONE, clock: {}, reducedMotion: true });
  await app.waitFor("id:panel-toggle");
  app.clock!.pause();

  await app.press("id:panel-toggle");
  await app.clock!.runFor(160);
  expect(app.shows("id:bottom-drawer")).toBe(true);
  expect(app.shows("id:slot-changes")).toBe(true);
  const halfH = app.layout("id:panel-body")!.height;

  // Expanding must keep half height during the first 75 ms fade-out, then switch at midpoint.
  await app.press("id:panel-size");
  await app.clock!.runFor(40);
  expect(app.layout("id:panel-body")!.height).toBe(halfH);
  await app.clock!.runFor(120);
  const expH = app.layout("id:panel-body")!.height;
  expect(expH).toBeGreaterThan(halfH + 100);

  // Closing from expanded must keep expanded height during the 75 ms fade-out before unmounting.
  await app.press("id:panel-close");
  await app.clock!.runFor(40);
  expect(app.shows("id:bottom-drawer")).toBe(true);
  expect(app.layout("id:panel-body")!.height).toBe(expH);
  await app.clock!.runFor(60);
  expect(app.shows("id:bottom-drawer")).toBe(false);

  // Double-tapping expand within 75 ms reverses cleanly back to half with full opacity.
  await app.press("id:panel-toggle");
  await app.clock!.runFor(160);
  await app.press("id:panel-size");
  await app.clock!.runFor(40);
  await app.press("id:panel-size");
  await app.clock!.runFor(160);
  expect(app.layout("id:panel-body")!.height).toBe(halfH);
  expect(app.viewStyle("id:bottom-drawer")!.effectiveOpacity).toBe(1);

  await app.press("id:panel-tab-files");
  await app.clock!.runFor(160);
  expect(app.shows("id:slot-files")).toBe(true);
});
