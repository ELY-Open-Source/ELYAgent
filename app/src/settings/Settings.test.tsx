import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;
const TABS = ["connection", "agents", "workflows", "mcp", "skills", "appearance", "general", "shortcuts"] as const;

test("settings sidebar stacks back button, title, and 5 vertical pages with liquid highlight, switches themes and language live", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-sidebar");
  await app.waitFor("id:settings-screen");
  await app.waitFor("id:settings-appearance");

  const sidebar = app.layout("id:sidebar")!;
  const back = app.layout("id:settings-close")!;
  const title = app.layout("id:settings-title")!;
  expect(sidebar.width).toBe(280);
  expect(back.x).toBeGreaterThanOrEqual(sidebar.x);
  expect(title.x).toBeGreaterThan(back.x);
  expect(title.y).toBeLessThan(app.layout("id:settings-tab-connection")!.y);

  // All 5 directory items stack vertically inside the sidebar (28 px each, no horizontal tab bar).
  const rects = TABS.map((tab) => app.layout(`id:settings-tab-${tab}`)!);
  for (let i = 0; i < rects.length; i++) {
    expect(rects[i].height).toBe(28);
    expect(rects[i].x).toBe(rects[0].x);
    expect(rects[i].x + rects[i].width).toBeLessThanOrEqual(sidebar.x + sidebar.width);
    if (i > 0) expect(rects[i].y).toBe(rects[i - 1].y + 28);
  }
  expect(app.layout("id:settings-screen")!.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
  expect(app.shows("id:settings-tab-pill")).toBe(true);

  // All 10 built-in palettes plus Omarchy follow & hook controls render when on Omarchy.
  expect(app.shows("id:theme-omarchy")).toBe(true);
  expect(app.shows("id:theme-orthographic")).toBe(true);
  expect(app.shows("id:theme-cobalt")).toBe(true);
  expect(app.shows("id:theme-carmine")).toBe(true);
  expect(app.shows("id:settings-omarchy-hook")).toBe(true);

  // Clicking a built-in palette updates active theme; toggling Omarchy hook updates hook state.
  await app.waitFor("text:fonts:IBM Plex Sans SC|Maple Mono NF CN");
  await app.press("id:theme-cobalt");
  await app.waitFor("text:theme:cobalt");
  await app.waitFor("text:fonts:IBM Plex Sans SC|Maple Mono NF CN");
  expect(app.accessibility("id:theme-cobalt")!.selected).toBe(true);
  await app.press("role:switch[Theme-switch hook]");
  await app.waitFor("text:hook:true");
  await app.press("role:switch[Theme-switch hook]");
  await app.waitFor("text:hook:false");

  // Storage write failure displays inline error on both Appearance and General tabs without rolling back.
  await app.press("id:toggle-fail-save");
  await app.press("id:theme-amber");
  await app.waitFor("text:theme:amber");
  await app.waitFor("text:Applied, but failed to save; will reset on restart");

  // Switching to the General tab updates locale live to Chinese across sidebar, page title, and body.
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-language");
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:设置");
  expect(app.shows("text:已生效，但保存失败，重启后恢复")).toBe(true);
  expect(app.shows("text:外观")).toBe(true);
  expect(app.shows("text:语言")).toBe(true);

  // With storage back, the error stays until the theme that failed to save saves too.
  await app.press("id:toggle-fail-save");
  await app.press("id:lang-zh-CN");
  await app.wait(50);
  expect(app.shows("id:settings-storage-error")).toBe(true);

  // Returning to Appearance shows Chinese palette names and Omarchy labels.
  await app.press("id:settings-tab-appearance");
  await app.waitFor("id:settings-appearance");
  await app.press("id:theme-amber");
  await app.waitUntil(() => !app.shows("id:settings-storage-error"));
  expect(app.shows("text:跟随系统主题")).toBe(true);
  expect(app.shows("text:钴蓝")).toBe(true);
  expect(app.shows("text:主题切换钩子")).toBe(true);

  // Switching back to English restores English labels live.
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-language");
  await app.press("id:lang-en");
  await app.waitFor("text:Settings");
  expect(app.shows("text:Appearance")).toBe(true);

  // Connection, Agents, and Workflows tabs render slots and machine selector only when >1 machine.
  await app.press("id:settings-tab-connection");
  await app.waitFor("id:slot-connection");
  expect(app.shows("id:settings-machine")).toBe(false);

  await app.press("id:settings-tab-agents");
  await app.waitFor("id:slot-agents");
  expect(app.shows("id:settings-machine")).toBe(true);
  expect(app.accessibility("id:slot-agents")!.label).toBe("local");

  // Header machine picker switches the active machine cleanly for Agents and Workflows.
  await app.press("id:settings-machine-select");
  await app.waitFor("id:settings-machine-select:menu");
  await app.press("id:settings-machine-select:item:1");
  await app.waitUntil(() => app.accessibility("id:slot-agents")!.label === "mac");

  await app.press("id:settings-tab-workflows");
  await app.waitFor("id:slot-workflows");
  expect(app.shows("id:settings-machine")).toBe(true);
  expect(app.accessibility("id:slot-workflows")!.label).toBe("mac");
  await app.host.send("ask-machine", "local");
  await app.waitUntil(() => app.accessibility("id:slot-workflows")!.label === "local");
  expect(app.texts()).toContain("asked:none");
  await app.press("id:settings-machine-select");
  await app.waitFor("id:settings-machine-select:menu");
  await app.press("id:settings-machine-select:item:1");
  await app.waitUntil(() => app.accessibility("id:slot-workflows")!.label === "mac");
  await app.host.send("ask-machine", "local");
  await app.waitUntil(() => app.accessibility("id:slot-workflows")!.label === "local");

  // Single machine hides the machine selector.
  await app.press("id:toggle-single-machine");
  expect(app.shows("id:settings-machine")).toBe(false);

  // Back button closes settings, restores session sidebar, and aligns Settings row title X with the sidebar heading X.
  const headingX = app.layout("id:settings-title")!.x;
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("id:settings-sidebar")).toBe(false);
  expect(app.accessibility("id:closed-count")!.label).toBe("1");
  expect(app.layout("id:open-settings-title")!.x).toBe(headingX);
});

test("closing settings over an active session with open the docked panel returns focus to the sidebar Settings row without ThreadHeader stealing it", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-screen");

  // Close initial settings via back button to reveal the active session with ThreadHeader and the docked panel.
  await app.press("id:settings-close");
  await app.waitFor("text:Real Session Title");
  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-body");

  // Open settings from the bottom sidebar row while the docked panel is open; hidden session tree and pane are unreachable.
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  expect(app.shows("id:settings-sidebar")).toBe(true);
  expect(app.shows("id:panel-body")).toBe(false);
  expect(app.accessibility("id:hidden-probe")).toBe(null);
  expect(app.accessibility("id:open-settings")).toBe(null);
  expect(app.accessibility("id:new-session")).toBe(null);
  for (let i = 0; i < 30; i++) {
    await app.keyboard.press("tab");
  }
  expect(app.accessibility("id:hidden-focused")!.label).toBe("0");

  // Escape closes settings (not the docked panel) and returns focus to the bottom Settings row.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("text:Real Session Title")).toBe(true);
  expect(app.shows("id:panel-body")).toBe(true);

  // ThreadHeader did not steal focus: pressing Enter immediately reopens Settings.
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-screen");
  expect(app.shows("id:settings-sidebar")).toBe(true);

  // Closing via the back button also returns focus to the bottom Settings row.
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-screen");
});

test("reduced motion cross-fades both columns over 150 ms and cancels a page switch reversed before 75 ms", async () => {
  const app = await open("./Settings.fixture.tsx", { ...VIEW, reducedMotion: true, clock: {} });
  await app.waitFor("id:settings-appearance");

  // Reversing Appearance -> General -> Appearance inside the 75 ms fade-out cancels the swap cleanly.
  app.clock!.pause();
  await app.press("id:settings-tab-general");
  await app.clock!.runFor(40);
  await app.press("id:settings-tab-appearance");
  await app.clock!.runFor(200);
  expect(app.accessibility("id:settings-tab-appearance")!.selected).toBe(true);
  expect(app.shows("id:settings-appearance")).toBe(true);
  expect(app.shows("id:settings-language")).toBe(false);

  // Full page switch completes after 150 ms cross-fade.
  await app.press("id:settings-tab-general");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-appearance")).toBe(true);
  await app.clock!.runFor(160);
  expect(app.shows("id:settings-language")).toBe(true);

  // Closing keeps both Settings sidebar and SettingsPane visible through the first 75 ms, then swaps to SessionTree + conversation.
  await app.keyboard.press("escape");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-sidebar")).toBe(true);
  expect(app.shows("id:settings-screen")).toBe(true);
  expect(app.shows("id:open-settings")).toBe(false);
  await app.clock!.runFor(45);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:open-settings")).toBe(true);
  expect(app.shows("text:Settings")).toBe(true);
  expect(app.shows("text:Real Session Title")).toBe(true);
  await app.clock!.runFor(100);

  // Reopening keeps both the bottom Settings label and the conversation visible through the first 75 ms, then swaps to Settings.
  await app.keyboard.press("enter");
  await app.clock!.runFor(40);
  expect(app.shows("id:open-settings")).toBe(true);
  expect(app.shows("text:Settings")).toBe(true);
  expect(app.shows("text:Real Session Title")).toBe(true);
  expect(app.shows("id:settings-screen")).toBe(false);
  await app.clock!.runFor(45);
  expect(app.shows("id:settings-sidebar")).toBe(true);
  expect(app.shows("id:settings-screen")).toBe(true);
  expect(app.shows("id:settings-appearance")).toBe(true);
  await app.clock!.runFor(100);
  app.clock!.resume();
});

test("reduced motion keeps Escape and click ownership aligned with wanted during both 75 ms fade-out windows", async () => {
  const app = await open("./Settings.fixture.tsx", { ...VIEW, reducedMotion: true, clock: {} });
  await app.waitFor("id:settings-appearance");
  app.clock!.pause();

  // Close initial Settings so the session sidebar and the docked panel are active.
  await app.keyboard.press("escape");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:open-settings")).toBe(true);

  // 1. the docked panel open -> click Settings -> press Escape at 40 ms: cancels opening, preserves the docked panel, returns focus to Settings row.
  await app.press("id:panel-toggle");
  await app.clock!.runFor(200);
  expect(app.shows("id:panel-body")).toBe(true);
  await app.press("id:open-settings");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:open-settings")).toBe(true);
  await app.keyboard.press("escape");
  await app.clock!.runFor(200);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:panel-body")).toBe(true);
  expect(app.shows("id:open-settings")).toBe(true);
  expect(app.shows("text:Real Session Title")).toBe(true);

  // Pressing Enter immediately starts opening Settings (proving focus is on open-settings); clicking open-settings at 40 ms also cancels.
  await app.keyboard.press("enter");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-screen")).toBe(false);
  await app.press("id:open-settings");
  await app.clock!.runFor(200);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:panel-body")).toBe(true);

  // Close the docked panel so case 2 tests with no the docked panel open.
  await app.keyboard.press("escape");
  await app.clock!.runFor(200);
  expect(app.shows("id:panel-body")).toBe(false);

  // 2. No the docked panel -> click Settings -> press Escape at 40 ms: cancels opening cleanly.
  await app.press("id:open-settings");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-screen")).toBe(false);
  await app.keyboard.press("escape");
  await app.clock!.runFor(200);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:open-settings")).toBe(true);

  // 4. Opening in progress (40 ms) -> clicking another session row leaves selection unchanged while Settings finishes opening.
  await app.press("id:open-settings");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.accessibility("id:new-session")).toBe(null);
  await app.press("text:Second Session");
  expect(app.accessibility("id:selected-session")!.label).toBe("s1");
  await app.clock!.runFor(45);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-screen")).toBe(true);
  expect(app.accessibility("id:selected-session")!.label).toBe("s1");

  // 3. Settings open on General -> press Escape -> tabs & back button disable during fade-out -> reopen at 40 ms restores Settings without remounting.
  await app.press("id:settings-tab-general");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-language")).toBe(true);
  const mountsBefore = app.accessibility("id:sidebar-mounts")!.label;
  await app.keyboard.press("escape");
  await app.clock!.runFor(40);
  expect(app.shows("id:settings-screen")).toBe(true);
  expect(app.shows("id:open-settings")).toBe(false);
  expect(app.accessibility("id:settings-tab-connection")).toBe(null);
  expect(app.accessibility("id:settings-close")).toBe(null);
  await app.press("id:reopen-settings");
  await app.clock!.runFor(200);
  expect(app.shows("id:settings-screen")).toBe(true);
  expect(app.shows("id:settings-language")).toBe(true);
  expect(app.accessibility("id:sidebar-mounts")!.label).toBe(mountsBefore);

  // Escape after restore closes Settings normally.
  await app.keyboard.press("escape");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-screen")).toBe(false);

  // Double-Escape LIFO during Settings close fade-out: open the docked panel, open Settings, Escape twice 40 ms apart closes both layers.
  await app.press("id:panel-toggle");
  await app.clock!.runFor(200);
  expect(app.shows("id:panel-body")).toBe(true);
  await app.press("id:open-settings");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-screen")).toBe(true);
  await app.keyboard.press("escape");
  await app.clock!.runFor(40);
  await app.keyboard.press("escape");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:panel-body")).toBe(false);

  // T51 regression: Search ("x") under Settings in reduced motion -> double Escape 40 ms apart closes both AND lands focus on Search row (not Settings).
  await app.press("id:search");
  await app.waitFor("id:search-input");
  await app.type("id:search-input", "x");
  await app.press("id:open-settings");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-screen")).toBe(true);
  await app.keyboard.press("escape");
  await app.clock!.runFor(40);
  await app.keyboard.press("escape");
  await app.clock!.runFor(80);
  await app.clock!.runFor(100);
  expect(app.shows("id:settings-screen")).toBe(false);
  expect(app.shows("id:search-input")).toBe(false);
  await app.keyboard.press("enter");
  await app.clock!.runFor(100);
  expect(app.shows("id:search-input")).toBe(true);
  expect(app.shows("id:settings-screen")).toBe(false);
  app.clock!.resume();
});

test("interrupting settings open, close, and tab highlight mid-flight keeps the live sidebar without snapping", async () => {
  const app = await open("./Settings.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:settings-sidebar");
  await app.clock!.runFor(400);

  // Pressing Escape while the vertical Highlight is mid-slide keeps the live Highlight mounted during its fade-out.
  app.clock!.pause();
  await app.press("id:settings-tab-connection");
  await app.clock!.runFor(90);
  await app.keyboard.press("escape");
  await app.clock!.runFor(15);
  expect(app.shows("id:settings-tab-pill")).toBe(true);
  expect(app.accessibility("id:settings-close")).toBe(null);
  await app.clock!.runFor(300);
  app.clock!.resume();
  expect(app.shows("id:settings-sidebar")).toBe(false);
  expect(app.shows("id:settings-screen")).toBe(false);

  // Reopen, close, then reopen while the session column fades back in (the second half of the close).
  await app.press("id:open-settings");
  await app.waitFor("id:settings-sidebar");
  app.clock!.pause();
  await app.press("id:settings-close");
  await app.clock!.runFor(160);
  await app.press("id:open-settings");
  await app.clock!.runFor(400);
  app.clock!.resume();
  await app.waitFor("id:settings-sidebar");
  await app.waitFor("id:settings-screen");
  expect(app.accessibility("id:open-settings")).toBe(null);

  // Close, let it settle, open, then press Escape 40 ms later (while the session column is still fading out).
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  app.clock!.pause();
  await app.press("id:open-settings");
  await app.clock!.runFor(40);
  await app.keyboard.press("escape");
  await app.clock!.runFor(400);
  app.clock!.resume();
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("id:open-settings")).toBe(true);
  expect(app.accessibility("id:open-settings")!.label).toBe("Settings");
});

test("settings hides Omarchy controls on non-Omarchy platforms", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-appearance");
  expect(app.shows("id:theme-omarchy")).toBe(true);

  await app.press("id:toggle-omarchy");
  expect(app.shows("id:theme-omarchy")).toBe(false);
  expect(app.shows("id:settings-omarchy-hook")).toBe(false);
  expect(app.shows("id:theme-orthographic")).toBe(true);
});

test("rapid desktop Settings tab switching settles cleanly in normal glide and reduced-motion cross-fade", async () => {
  const app = await open("./Settings.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:settings-page-appearance");
  app.clock!.pause();

  await app.press("id:settings-tab-general");
  await app.clock!.runFor(45);
  expect(app.shows("id:settings-page-general")).toBe(true);
  await app.press("id:settings-tab-connection");
  await app.clock!.runFor(260);
  expect(app.shows("id:settings-page-connection")).toBe(true);
  expect(app.viewStyle("id:settings-page-connection")!.opacity).toBe(1);

  const reduced = await open("./Settings.fixture.tsx", { ...VIEW, reducedMotion: true, clock: {} });
  await reduced.waitFor("id:settings-page-appearance");
  reduced.clock!.pause();

  await reduced.press("id:settings-tab-general");
  await reduced.clock!.runFor(40);
  // Mid-fade reversal back to the still-shown tab restores it cleanly.
  expect(reduced.shows("id:settings-page-appearance")).toBe(true);
  await reduced.press("id:settings-tab-appearance");
  await reduced.clock!.runFor(120);
  expect(reduced.shows("id:settings-page-appearance")).toBe(true);
  await reduced.press("id:settings-tab-general");
  await reduced.clock!.runFor(200);
  expect(reduced.shows("id:settings-page-general")).toBe(true);
});

test("appearance exposes Windows Mica/Acrylic, macOS vibrancy, Linux compositor blur, hides on mobile, and disables opacity when off", async () => {
  const win = await open("./Settings.fixture.tsx", VIEW);
  await win.waitFor("id:settings-backdrop");
  expect(win.shows("id:backdrop-none")).toBe(true);
  expect(win.shows("id:backdrop-mica")).toBe(true);
  expect(win.shows("id:backdrop-mica-alt")).toBe(true);
  expect(win.shows("id:backdrop-acrylic")).toBe(true);
  expect(win.shows("id:settings-opacity-slider")).toBe(true);
  expect(win.accessibility("id:last-backdrop")!.label).toBe("window");

  await win.press("id:backdrop-acrylic");
  await win.waitUntil(() => win.accessibility("id:last-backdrop")!.label === "popover");
  await win.press("id:backdrop-mica-alt");
  await win.waitUntil(() => win.accessibility("id:last-backdrop")!.label === "sidebar");
  await win.press("id:backdrop-none");
  await win.waitUntil(() => win.accessibility("id:last-backdrop")!.label === "none");
  expect(win.accessibility("id:settings-opacity-slider")!.disabled).toBe(true);

  const mac = await open("./Settings.fixture.tsx", { width: 920, height: 640, platform: "macos" });
  await mac.waitFor("id:settings-backdrop");
  expect(mac.shows("id:backdrop-window")).toBe(true);
  expect(mac.shows("id:backdrop-sidebar")).toBe(true);
  expect(mac.shows("id:backdrop-hud")).toBe(true);
  expect(mac.shows("id:backdrop-acrylic")).toBe(false);
  await mac.press("id:backdrop-hud");
  await mac.waitUntil(() => mac.accessibility("id:last-backdrop")!.label === "hud");

  const linux = await open("./Settings.fixture.tsx", { width: 920, height: 640, platform: "linux" });
  await linux.waitFor("id:settings-backdrop");
  expect(linux.shows("id:settings-backdrop-toggle")).toBe(true);
  await linux.press("id:settings-backdrop-toggle");
  await linux.waitUntil(() => linux.accessibility("id:last-backdrop")!.label === "none");
  await linux.press("id:settings-backdrop-toggle");
  await linux.waitUntil(() => linux.accessibility("id:last-backdrop")!.label === "window");

  const ios = await open("./Settings.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await ios.waitFor("id:settings-appearance");
  expect(ios.shows("id:settings-backdrop")).toBe(false);
});

test("each palette is a small square of its own colors in the appearance shown, beside its name in ordinary case (T194)", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-themes");
  const names = ["Orthographic", "Amber", "Volt", "Phosphor", "Verdigris", "Cyanotype", "Cobalt", "Ultraviolet", "Magenta", "Carmine"];
  for (const name of names) expect(app.accessibility(`id:theme-${name.toLowerCase()}`)!.label).toBe(name);
  const colors = (id: string) => [app.viewStyle(`id:theme-swatch-${id}`)!.backgroundColor, app.viewStyle(`id:theme-accent-${id}`)!.backgroundColor];
  expect([colors("orthographic"), colors("cobalt")]).toEqual([["#f2f1eeff", "#cc4a14ff"], ["#e7e4eaff", "#0022ffff"]]);
  await app.setColorScheme("dark");
  await app.waitUntil(() => colors("cobalt")[0] === "#111111ff");
  expect([colors("orthographic"), colors("cobalt")]).toEqual([["#1e1d1cff", "#d65018ff"], ["#111111ff", "#566dffff"]]);
  await app.setColorScheme("light");
  await app.waitUntil(() => colors("cobalt")[0] === "#e7e4eaff");
});

test("General names each language in itself, whichever the app shows (T195)", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-language");
  const names = () => [app.accessibility("id:lang-zh-CN")!.label, app.accessibility("id:lang-en")!.label];
  expect([app.shows("text:中文"), app.shows("text:English"), names()]).toEqual([true, true, ["中文", "English"]]);
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:通用");
  expect([app.shows("text:中文"), app.shows("text:English"), names()]).toEqual([true, true, ["中文", "English"]]);
});

test("the notification switch starts on, says when the system refuses, and turning it off clears that", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-appearance");
  expect([app.count("id:settings-notify"), app.count("id:settings-update")]).toEqual([0, 0]);
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-notify");
  await app.waitFor("id:settings-notify-note");
  const top = (id: string) => app.layout(`id:${id}`)!.y;
  expect([top("settings-language") < top("settings-notify"), top("settings-notify") < top("settings-update")]).toEqual([true, true]);
  expect(app.texts()).toContain("Notifications are disabled for Ely in system settings.");
  await app.press("id:settings-notify-toggle");
  await app.waitUntil(() => app.count("id:settings-notify-note") === 0);
  await app.press("id:settings-notify-toggle");
  await app.waitFor("id:settings-notify-note");
});

test("the shortcuts page shows each command's keystroke, records until Escape, and resets to the defaults", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("id:settings-shortcuts");
  expect(app.accessibility("id:shortcut:palette")!.value).toBe("Ctrl+K");
  expect(app.accessibility("id:shortcut:pin")!.value).toBe("None");
  await app.press("id:shortcut:pin");
  await app.waitUntil(() => app.accessibility("id:shortcut:pin")!.value === "Press keys…");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.accessibility("id:shortcut:pin")!.value === "None");
  expect(app.shows("id:settings-shortcuts")).toBe(true);
  await app.press("id:shortcuts-reset");
  expect(app.accessibility("id:shortcut:palette")!.value).toBe("Ctrl+K");
});

test("on a real window the shortcuts page records a key press, moves a taken keystroke, and refuses a bare key", async () => {
  const headless = await open("./Settings.fixture.tsx", { ...VIEW, urlScheme: "ely://probe" }).then(
    () => true,
    (e: { code?: string }) => {
      if (e.code !== "ERR_NSH_TEST_UNSUPPORTED") throw e;
      return false;
    },
  );
  if (headless) return console.warn("settings test: key presses reach a focused view only with --target; recording is checked there");
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("id:settings-shortcuts");
  await app.press("id:shortcut:pin");
  await app.keyboard.press("ctrl+k");
  await app.waitUntil(() => app.accessibility("id:shortcut:pin")!.value === "Ctrl+K");
  expect(app.accessibility("id:shortcut:palette")!.value).toBe("None");
  expect(app.texts()).toContain("Ctrl+K moved from cmd palette");
  await app.press("id:shortcut:new");
  await app.keyboard.press("y");
  await app.waitFor("text:Include a modifier key (Ctrl, Alt, Shift, ⌘) or use F1–F24");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.accessibility("id:shortcut:new")!.value === "Ctrl+N");
});

test("a command without a shortcut has a blank box until its row is hovered or the box has the keyboard focus, then it offers Set in the same place; screen readers always hear it is unset (T193)", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("id:shortcut:pin");
  const place = () => {
    const [box, line] = [app.layout("id:shortcut:pin")!, app.layout("id:shortcut-row:pin")!];
    return [box.x + box.width, box.y - line.y, box.height, line.height];
  };
  const spoken = () => [app.accessibility("id:shortcut:pin")!.label, app.accessibility("id:shortcut:pin")!.value];
  const rest = place();
  const box = app.viewStyle("id:shortcut:pin")!;
  expect([app.shows("text:None"), app.shows("text:Set"), app.shows("id:shortcut:palette >> text:Ctrl+K")]).toEqual([false, false, true]);
  expect([box.borderColors?.every((c) => c.endsWith("00")) ?? true, box.backgroundColor ?? null]).toEqual([true, null]);
  expect(spoken()).toEqual(["Shortcut for cmd pin", "None"]);

  await app.hover("id:shortcut-row:pin >> text:cmd pin");
  await app.waitFor("id:shortcut:pin >> text:Set");
  expect([app.count("text:Set"), place(), spoken()]).toEqual([1, rest, ["Shortcut for cmd pin", "None"]]);
  await app.hover("id:shortcut-row:palette");
  await app.waitUntil(() => !app.shows("text:Set"));

  for (let i = 0; i < 60 && !app.shows("id:shortcut:pin >> text:Set"); i++) await app.keyboard.press("tab");
  expect([app.count("text:Set"), place()]).toEqual([1, rest]);
  await app.keyboard.press("enter");
  await app.waitFor("id:shortcut:pin >> text:Press keys…");
  await app.keyboard.press("escape");
  await app.waitFor("id:shortcut:pin >> text:Set");
});

test("the shortcuts page starts with the send key: Return by default, Ctrl+Return when chosen, kept in settings.sendKey across a restart, back to Return on Reset defaults; a stored value it cannot read shows its own error (T127)", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("id:shortcut-row:send");
  expect(app.layout("id:shortcut-row:send")!.y).toBeLessThan(app.layout("id:shortcut-row:palette")!.y);
  expect(app.shows("text:Send message")).toBe(true);
  expect([app.accessibility("id:shortcut-send:enter")!.label, app.accessibility("id:shortcut-send:mod-enter")!.label]).toEqual(["Enter", "Ctrl+Enter"]);
  expect(app.accessibility("id:shortcut-send:enter")!.selected).toBe(true);
  await app.press("id:shortcut-send:mod-enter");
  await app.waitUntil(() => app.storage()["settings.sendKey"] === "mod-enter");
  await app.press("id:shortcuts-reset");
  await app.waitUntil(() => app.storage()["settings.sendKey"] === "enter");
  expect(app.accessibility("id:shortcut-send:enter")!.selected).toBe(true);
  await app.press("id:shortcut-send:mod-enter");
  await app.waitUntil(() => app.storage()["settings.sendKey"] === "mod-enter");

  const again = await open("./Settings.fixture.tsx", { ...VIEW, storage: { "settings.sendKey": "mod-enter" } });
  await again.press("id:settings-tab-shortcuts");
  await again.waitUntil(() => again.accessibility("id:shortcut-send:mod-enter")?.selected === true);

  const bad = await open("./Settings.fixture.tsx", { ...VIEW, storage: { "settings.sendKey": "space" } });
  await bad.press("id:settings-tab-shortcuts");
  await bad.waitFor("id:shortcuts-send-error");
  expect(bad.shows("id:shortcuts-note")).toBe(false);
  expect(bad.accessibility("id:shortcut-send:enter")!.selected).toBe(true);
});

test("a phone keeps all seven settings pages (PRD 212, 227)", async () => {
  const ios = await open("./Settings.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await ios.waitFor("id:settings-tabs");
  for (const tab of ["connection", "agents", "workflows", "mcp", "skills", "appearance", "general"]) expect(ios.count(`id:settings-tab-${tab}`)).toBe(1);
  expect(ios.count("id:settings-tab-shortcuts")).toBe(0);
});
