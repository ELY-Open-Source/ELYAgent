import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;
/** The desktop's collapsed button and its margin from the window's corner (T52). */
const FAB = 40;
const MARGIN = 16;

test("collapsed bottom-right button morphs into opaque panel, keeps fixed anchor across compact/expanded, switches Follow-up/Files, and closes with Escape", async () => {
  const app = await open("./FloatPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");

  // Collapsed button sits at bottom-right anchor and does not block background interactions.
  const fab = app.layout("id:float-panel")!;
  expect(fab.width).toBe(FAB);
  expect(fab.height).toBe(FAB);
  expect(fab.x + fab.width).toBe(VIEW.width - MARGIN);
  expect(fab.y + fab.height).toBe(VIEW.height - MARGIN);
  expect(app.accessibility("id:panel-toggle")!.expanded).toBe(false);
  expect(app.viewStyle("id:panel-content")!.opacity).toBe(0);

  await app.press("id:bg-action");
  await app.waitFor("text:bg-clicks:1");

  // Opening expands from the same bottom-right anchor into compact panel showing Follow-up mode.
  await app.press("id:panel-toggle");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === 360);
  const compact = app.layout("id:float-panel")!;
  expect(compact.x + compact.width).toBe(VIEW.width - MARGIN);
  expect(compact.y + compact.height).toBe(VIEW.height - MARGIN);
  expect(app.viewStyle("id:float-panel")!.opacity).toBe(1);
  expect(app.shows("id:slot-followup")).toBe(true);
  expect(app.shows("id:slot-files")).toBe(false);
  expect(app.accessibility("id:panel-tab-followup")!.selected).toBe(true);
  expect(app.accessibility("id:panel-tab-files")!.selected).toBe(false);
  expect(app.spanStyle("id:panel-tab-followup >> text:Follow-up").lineHeight).toBe(16);

  // Switching to Files mode updates selection and slot content.
  await app.press("id:panel-tab-files");
  await app.waitFor("id:slot-files");
  expect(app.shows("id:slot-followup")).toBe(false);
  expect(app.accessibility("id:panel-tab-files")!.selected).toBe(true);
  expect(app.accessibility("id:panel-tab-followup")!.selected).toBe(false);

  // Expanding grows to ~half flow width while keeping the exact same bottom-right anchor.
  await app.press("id:panel-size");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === Math.round(VIEW.width * 0.5));
  const expanded = app.layout("id:float-panel")!;
  expect(expanded.x + expanded.width).toBe(VIEW.width - MARGIN);
  expect(expanded.y + expanded.height).toBe(VIEW.height - MARGIN);
  expect(expanded.height).toBeGreaterThan(compact.height);

  // Toggling size again returns to compact at the same anchor.
  await app.press("id:panel-size");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === 360);

  // Escape closes the panel and restores keyboard focus to the collapsed button (Enter re-opens it).
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === FAB);
  expect(app.accessibility("id:panel-toggle")!.expanded).toBe(false);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === 360);
  // Preserves last selected mode (Files).
  expect(app.shows("id:slot-files")).toBe(true);

  // Close button collapses back to FAB.
  await app.press("id:panel-close");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === FAB);
});

test("a short window caps the expanded panel at the desktop margin on every side", async () => {
  const short = { width: 440, height: 200, platform: "windows" } as const;
  const app = await open("./FloatPanel.fixture.tsx", short);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === 176);
  await app.press("id:panel-size");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === 220);
  const expanded = app.layout("id:float-panel")!;
  expect(expanded.y).toBe(MARGIN);
  expect(expanded.y + expanded.height).toBe(short.height - MARGIN);
  expect(expanded.x + expanded.width).toBe(short.width - MARGIN);
});

test("the header keeps the same room left of the tabs, above them and right of the close button at even and odd panel widths, compact and expanded", async () => {
  for (const [width, compact, expanded] of [[440, 176, 220], [442, 177, 221]] as const) {
    const app = await open("./FloatPanel.fixture.tsx", { width, height: 400, platform: "windows" });
    await app.waitFor("id:panel-toggle");
    await app.press("id:panel-toggle");
    for (const [want, press] of [[compact, false], [expanded, true]] as const) {
      if (press) await app.press("id:panel-size");
      await app.waitUntil(() => app.layout("id:float-panel")!.width === want);
      const panel = app.layout("id:float-panel")!;
      const tabs = app.layout("id:panel-tabs")!;
      const close = app.layout("id:panel-close")!;
      const left = tabs.x - panel.x;
      expect([tabs.y - panel.y, panel.x + panel.width - (close.x + close.width)]).toEqual([left, left]);
    }
  }
});

test("fixed anchor cannot be dragged away from bottom-right corner", async () => {
  const app = await open("./FloatPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitUntil(() => app.layout("id:float-panel")!.width === 360);
  const before = app.layout("id:float-panel")!;

  await app.drag("id:panel-header", { x: -200, y: -120 });
  const after = app.layout("id:float-panel")!;
  expect(after.x).toBe(before.x);
  expect(after.y).toBe(before.y);
});

test("reduced motion uses 150 ms cross-fade without liquid bridge and supports rapid cancellation", async () => {
  const app = await open("./FloatPanel.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true });
  await app.waitFor("id:panel-toggle");
  app.clock!.pause();

  // Rapid double press cancels opening mid cross-fade.
  await app.press("id:panel-toggle");
  await app.clock!.runFor(30);
  expect(app.layout("id:float-panel")!.width).toBe(FAB);
  expect(app.shows("id:float-liquid-bridge")).toBe(false);
  await app.press("id:panel-toggle");
  await app.clock!.runFor(200);
  expect(app.layout("id:float-panel")!.width).toBe(FAB);
  expect(app.viewStyle("id:float-panel")!.opacity).toBe(1);

  // Opening completes after 150 ms without mounting the liquid bridge.
  await app.press("id:panel-toggle");
  await app.clock!.runFor(160);
  expect(app.layout("id:float-panel")!.width).toBe(360);
  expect(app.shows("id:float-liquid-bridge")).toBe(false);
  expect(app.viewStyle("id:float-panel")!.opacity).toBe(1);

  // Switching mode cross-fades cleanly.
  await app.press("id:panel-tab-files");
  await app.clock!.runFor(160);
  expect(app.shows("id:slot-files")).toBe(true);

  // Interrupting a size cross-fade with Escape keeps targetSize synced so reopening expands on first click.
  await app.press("id:panel-size");
  await app.clock!.runFor(30);
  await app.keyboard.press("escape");
  await app.clock!.runFor(200);
  expect(app.layout("id:float-panel")!.width).toBe(FAB);

  await app.press("id:panel-toggle");
  await app.clock!.runFor(200);
  expect(app.layout("id:float-panel")!.width).toBe(360);
  await app.press("id:panel-size");
  await app.clock!.runFor(200);
  expect(app.layout("id:float-panel")!.width).toBe(Math.round(VIEW.width * 0.5));
});

test("reduced motion keeps tab indicator aligned when size and mode cross-fades overlap on narrow flow", async () => {
  const narrow = { width: 440, height: 400, platform: "windows", clock: {}, reducedMotion: true } as const;
  const app = await open("./FloatPanel.fixture.tsx", narrow);
  await app.waitFor("id:panel-toggle");
  app.clock!.pause();

  await app.press("id:panel-toggle");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.layout("id:float-panel")!.width).toBe(176);

  // Start expanding, then switch to Files before the size fade-out commits.
  await app.press("id:panel-size");
  await app.clock!.runFor(30);
  await app.press("id:panel-tab-files");
  await app.clock!.runFor(60);
  await app.clock!.runFor(100);
  await app.clock!.runFor(100);

  expect(app.layout("id:float-panel")!.width).toBe(220);
  expect(app.shows("id:slot-files")).toBe(true);
  expect(app.accessibility("id:panel-tab-files")!.selected).toBe(true);
  // Pill width and tab width reflect the expanded 220 px panel inside its border (tabWidth = 59, pill = 43), and normalized pill=1 maps to 59 px.
  expect(app.layout("id:panel-tab-files")!.width).toBe(59);
  expect(app.layout("id:panel-tab-pill")!.width).toBe(43);
});

test("toggling size during open transition still unmounts the liquid bridge cleanly", async () => {
  const app = await open("./FloatPanel.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:panel-toggle");
  app.clock!.pause();

  await app.press("id:panel-toggle");
  expect(app.shows("id:float-liquid-bridge")).toBe(true);
  // Wait past the 30% hit-testing handoff so panel controls are active while the bridge is still fading out.
  await app.clock!.runFor(100);
  await app.press("id:panel-size");
  await app.clock!.runFor(400);
  expect(app.shows("id:float-liquid-bridge")).toBe(false);
  expect(app.layout("id:float-panel")!.width).toBe(Math.round(VIEW.width * 0.5));
});

test("pressing the still-visible collapsed button during the opening early fade reverses the transition", async () => {
  const app = await open("./FloatPanel.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:panel-toggle");
  app.clock!.pause();

  await app.press("id:panel-toggle");
  await app.clock!.runFor(40);
  // FAB is still visible (< 30% of 280 ms) and still receives the second press to reverse open.
  await app.press("id:panel-toggle");
  await app.clock!.runFor(320);
  expect(app.layout("id:float-panel")!.width).toBe(FAB);
  expect(app.accessibility("id:panel-toggle")!.expanded).toBe(false);
});

test("rapid tab switching settles cleanly in both normal directional glide and reduced-motion cross-fade", async () => {
  const app = await open("./FloatPanel.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:panel-toggle");
  app.clock!.pause();

  await app.press("id:panel-toggle");
  await app.clock!.runFor(320);
  await app.press("id:panel-tab-files");
  await app.clock!.runFor(35);
  expect(app.shows("id:slot-files")).toBe(true);
  await app.press("id:panel-tab-followup");
  await app.clock!.runFor(200);
  expect(app.shows("id:slot-followup")).toBe(true);
  expect(app.accessibility("id:panel-tab-followup")!.selected).toBe(true);
  expect(app.viewStyle("id:panel-body")!.opacity).toBe(1);

  const reduced = await open("./FloatPanel.fixture.tsx", { ...VIEW, reducedMotion: true, clock: {} });
  await reduced.waitFor("id:panel-toggle");
  reduced.clock!.pause();

  await reduced.press("id:panel-toggle");
  await reduced.clock!.runFor(200);
  await reduced.press("id:panel-tab-files");
  await reduced.clock!.runFor(40);
  // Before 75 ms midpoint, Follow-up stays shown; reversing back restores opacity directly without blank-swapping.
  expect(reduced.shows("id:slot-followup")).toBe(true);
  await reduced.press("id:panel-tab-followup");
  await reduced.clock!.runFor(40);
  expect(reduced.shows("id:slot-followup")).toBe(true);
  await reduced.clock!.runFor(80);
  expect(reduced.shows("id:slot-followup")).toBe(true);
  expect(reduced.accessibility("id:panel-tab-followup")!.selected).toBe(true);
  expect(reduced.viewStyle("id:panel-body")!.opacity).toBe(1);

  await reduced.press("id:panel-tab-files");
  await reduced.clock!.runFor(40);
  expect(reduced.shows("id:slot-followup")).toBe(true);
  await reduced.clock!.runFor(140);
  expect(reduced.shows("id:slot-files")).toBe(true);
  expect(reduced.accessibility("id:panel-tab-files")!.selected).toBe(true);
});
