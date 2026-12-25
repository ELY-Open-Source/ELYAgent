import { expect, open, test } from "nsh/test";

/** A home with no core.json: Core has never started. Stubs drop an error's `code`, so the missing file comes from the real read. */
const NO_CORE = { os: { homedir: ".tmp/no-core" } };

test("without Core the sidebar reports unavailable service with a retry button", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("text:Local service unavailable");
  expect(app.shows("id:conn-retry")).toBe(true);
  expect(app.layout("id:sidebar")?.width).toBe(280);
  await expect(app.press("id:new-session")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.accessibility("id:thread-title")!.label).toBe("New session");
  expect(app.shows("id:new-machine")).toBe(false);
  expect(app.accessibility("id:new-dir")!.disabled).toBe(true);
  expect(app.shows("id:composer")).toBe(true);
  expect(app.accessibility("id:composer-setup")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Goal]")!.disabled).toBe(true);
  expect(app.accessibility("role:checkbox[Swarm]")!.disabled).toBe(true);
});

test("the tray icon shows no work and its menu has only Open and Quit", async () => {
  const trays: { icon: { url: string }; tooltip: string; menu: { label: string; role?: string }[] }[] = [];
  const app = await open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "windows",
    modules: { ...NO_CORE, "nsh/desktop": { "Tray.set": (options: (typeof trays)[number]) => void trays.push(options) } },
  });
  await app.waitFor("id:conn");
  const tray = trays[trays.length - 1];
  expect(tray.icon.url).toBe("asset:/src/tray/idle.svg");
  expect(tray.tooltip).toBe("Ely");
  expect(tray.menu).toEqual([{ label: "Open" }, { label: "Quit", role: "quit" }]);
});

test("closing the window hides it while keeping the tray icon and app alive; a reopen shows it again", async () => {
  const trays: ({ icon: { url: string }; tooltip: string; menu: { label: string; role?: string }[] } | null)[] = [];
  const app = await open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "windows",
    modules: { ...NO_CORE, "nsh/desktop": { "Tray.set": (options: (typeof trays)[number]) => void trays.push(options) } },
  });
  await app.waitFor("id:conn");
  const before = trays[trays.length - 1];
  expect(before).not.toBeNull();
  expect(before!.icon.url).toBe("asset:/src/tray/idle.svg");

  await app.window("main").pressClose();
  expect(app.window("main").state()!.visible).toBe(false);
  expect(app.quit()).toBe(false);
  // Closing the window must leave the tray icon registered (never cleared with Tray.set(null)).
  const afterClose = trays[trays.length - 1];
  expect(afterClose).not.toBeNull();
  expect(afterClose!.icon.url).toBe("asset:/src/tray/idle.svg");
  expect(afterClose!.menu.map((m) => m.label)).toEqual(["Open", "Quit"]);

  await app.reopen();
  expect(app.window("main").state()!.visible).toBe(true);
  expect(app.window("main").state()!.focused).toBe(true);
  expect(trays[trays.length - 1]).not.toBeNull();
});

/** The main column of a new session stacks the title, the thread, the input card and its line, the last two in its middle and at most 820 wide. */
function expectColumn(app: Awaited<ReturnType<typeof open>>) {
  const thread = app.layout("id:thread")!;
  const header = app.layout("id:thread-header")!;
  const card = app.layout("id:composer-card")!;
  expect([header.x, header.y, header.width]).toEqual([thread.x, thread.y, thread.width]);
  expect(card.y).toBeGreaterThan(header.y + header.height);
  expect(card.width).toBe(Math.min(820, thread.width - 32));
  expect(card.x + card.width / 2).toBe(thread.x + thread.width / 2);
  const line = app.layout("id:composer-status")!;
  expect([line.x, line.width, line.y >= card.y + card.height]).toEqual([card.x, card.width, true]);
  const composer = app.layout("id:composer")!;
  expect(Math.abs(composer.y + composer.height / 2 - (thread.y + thread.height / 2))).toBeLessThanOrEqual(1);
}

test("the main column stacks the title, the thread and the input card, before and after Settings hides it", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:composer-card");
  expectColumn(app);
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expectColumn(app);
});

test("settings replaces the sidebar with the settings directory, switches language live across UI and tray, and back or Escape closes and restores focus", async () => {
  const trays: { icon: { url: string }; tooltip: string; menu: { label: string; role?: string }[] }[] = [];
  const app = await open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "windows",
    modules: { ...NO_CORE, "nsh/desktop": { "Tray.set": (options: (typeof trays)[number]) => void trays.push(options) } },
  });
  await app.waitFor("id:open-settings");
  const bottomTitleX = app.layout("id:open-settings-title")!.x;
  await app.type("id:composer-input", "keep this draft");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.waitFor("id:settings-sidebar");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows("id:open-settings")).toBe(false);
  expect(app.layout("id:settings-title")!.x).toBe(bottomTitleX);
  expect(app.layout("id:settings-sidebar")!.x).toBeGreaterThanOrEqual(app.layout("id:sidebar")!.x);
  expect(app.layout("id:settings-tab-agents")!.y).toBe(app.layout("id:settings-tab-connection")!.y + 28);

  await app.press("id:settings-tab-general");
  await app.waitFor("id:lang-zh-CN");
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:设置");
  expect(trays[trays.length - 1].menu).toEqual([{ label: "打开" }, { label: "退出", role: "quit" }]);

  // Escape closes Settings, keeps unsent composer text intact, and returns focus to the sidebar Settings row.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await app.waitFor("text:本地服务未就绪");
  expect(app.shows("id:composer")).toBe(true);
  expect(app.shows("text:keep this draft")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-screen");

  // Back button closes Settings and returns focus to the sidebar Settings row too.
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-screen");
});

test("with every machine offline the new-session shortcut does nothing, so Settings stays open", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:composer-card");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.keyboard.press("mod+n");
  await new Promise((r) => setTimeout(r, 300));
  expect(app.shows("id:settings-screen")).toBe(true);
});

test("opening Settings over an active sidebar search hides the search; Escape closes Settings first, revealing the search, and the next Escape closes the search", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:conn");
  await app.press("id:search");
  await app.type("id:search-input", "x");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  expect(app.shows("id:search-input")).toBe(false);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("id:search-input")).toBe(true);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
});

test("Windows frameless WindowBar renders flush right caption controls, toggles maximize/restore and minimize, switches locale live, and hides to tray on close", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:window-bar");
  const bar = app.layout("id:window-bar")!;
  const close = app.layout("id:window-close")!;
  const main = app.layout("id:main")!;
  expect(bar.height).toBe(36);
  expect(main.y).toBe(bar.y + bar.height);
  expect(close.x + close.width).toBe(1200);

  expect(app.accessibility("id:window-drag")!.label).toBe("Ely");
  expect(app.accessibility("id:window-minimize")!.label).toBe("Minimize");
  expect(app.accessibility("id:window-maximize")!.label).toBe("Maximize");
  expect(app.accessibility("id:window-close")!.label).toBe("Close");

  // Maximize -> Restore -> Normal via custom caption button.
  await app.press("id:window-maximize");
  await app.waitUntil(() => app.window("main").state()?.mode === "maximized");
  expect(app.accessibility("id:window-maximize")!.label).toBe("Restore");
  await app.press("id:window-maximize");
  await app.waitUntil(() => app.window("main").state()?.mode === "normal");
  expect(app.accessibility("id:window-maximize")!.label).toBe("Maximize");

  // Minimize via custom caption button, then restore.
  await app.press("id:window-minimize");
  await app.waitUntil(() => app.window("main").state()?.minimized === true);
  await app.reopen();
  await app.waitUntil(() => app.window("main").state()?.minimized === false);

  // Switch locale live and verify localized caption accessible names.
  await app.press("id:open-settings");
  await app.waitFor("id:settings-tab-general");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:lang-zh-CN");
  await app.press("id:lang-zh-CN");
  await app.waitUntil(() => app.accessibility("id:window-close")!.label === "关闭");
  expect(app.accessibility("id:window-minimize")!.label).toBe("最小化");
  expect(app.accessibility("id:window-maximize")!.label).toBe("最大化");

  // Close button hides to tray instead of quitting, and reopen restores visibility.
  await app.press("id:window-close");
  expect(app.window("main").state()!.visible).toBe(false);
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("main").state()!.visible).toBe(true);
});

test("macOS and Linux hidden titlebar render WindowBar without duplicate custom Windows caption controls", async () => {
  for (const os of ["macos", "linux"] as const) {
    const app = await open("./App.tsx", { width: 1200, height: 800, platform: os, modules: NO_CORE });
    await app.waitFor("id:window-bar");
    expect(app.layout("id:window-bar")!.height).toBeGreaterThanOrEqual(36);
    expect(app.shows("id:window-controls")).toBe(false);
    expect(app.shows("id:window-close")).toBe(false);
  }
});

test("at 1200x480 with an 8-line main composer and 36pt WindowBar, thread-stage preserves enough room for expanded Follow-up history", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 480, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "1\n2\n3\n4\n5\n6\n7\n8");
  expect(app.layout("id:window-bar")!.height).toBe(36);
  expect(app.layout("id:composer-input")!.height).toBe(160);
  const stage = app.layout("id:thread-stage")!;
  expect(stage.height).toBeGreaterThanOrEqual(200);
});

test("T207: a newer version shows on the machine card from the start, without the General page, and the card then opens that page", async () => {
  const found = { version: "9.9.9", canInstall: false, url: "https://example.com/v9.9.9" };
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: { ...NO_CORE, "nsh/updater": { checkForUpdate: () => found } } });
  await app.waitFor("text:Update 9.9.9");
  expect(app.shows("id:settings-screen")).toBe(false);
  await app.press("id:machine-card");
  await app.waitFor("id:settings-update");

  const latest = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: { ...NO_CORE, "nsh/updater": { checkForUpdate: () => null } } });
  await latest.waitFor("id:machine-card");
  await latest.press("id:machine-card");
  await latest.waitFor("text:Core offline");
});

for (const [os, want] of [["android", 1], ["ios", 0], ["windows", 1]] as const)
  test(`T207: ${os} ${want ? "looks for a newer version as the app starts" : "has no updater and never looks for a newer version"}`, async () => {
    let checks = 0;
    const app = await open("./App.tsx", { width: 1200, height: 800, platform: os, modules: { ...NO_CORE, "nsh/updater": { checkForUpdate: () => (checks++, null) } } });
    await app.waitFor(os === "windows" ? "id:machine-card" : "id:mobile-onboarding");
    await app.wait(100);
    expect(checks).toBe(want);
  });

test("T224: Ctrl+B folds the sidebar away, and the search command brings it back with its field", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:sidebar");
  await app.keyboard.press("ctrl+b");
  await app.waitUntil(() => !app.shows("id:sidebar"));
  await app.keyboard.press("ctrl+f");
  await app.waitFor("id:search-input");
  await app.keyboard.press("x");
  await app.waitUntil(() => app.value("id:search-input") === "x");
});

test("T224: Back and Forward go through the pages of Settings and Automations by key and by the window bar's keys, whichever is open, and rest at the ends", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:sidebar");
  const can = () => ["back", "forward"].map((k) => app.enabled(`id:history-${k}`));
  expect(can()).toEqual([false, false]);
  await app.press("id:automations");
  await app.waitFor("id:automations-page");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-page-appearance");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-page-general");
  expect(can()).toEqual([true, false]);
  await app.keyboard.press("alt+left");
  await app.waitFor("id:settings-page-appearance");
  await app.press("id:history-back");
  await app.waitUntil(() => app.shows("id:automations-page"));
  expect(can()).toEqual([false, true]);
  await app.press("id:history-forward");
  await app.waitFor("id:settings-page-appearance");
  await app.keyboard.press("alt+right");
  await app.waitFor("id:settings-page-general");
});

test("T224: Appearance sets how wide the conversation gets while its own page keeps 720, and the choice is there after a restart", async () => {
  for (const [stored, width] of [[undefined, 820], ["narrow", 700], ["wide", 1040], ["full", null], ["junk", 820]] as const) {
    const app = await open("./App.tsx", { width: 1700, height: 800, platform: "windows", modules: NO_CORE, storage: stored ? { "settings.width": stored } : {} });
    await app.waitFor("id:composer-card");
    const main = app.layout("id:thread")!.width;
    await app.waitUntil(() => app.layout("id:composer-card")!.width === (width ?? main - 48));
  }
  const app = await open("./App.tsx", { width: 1700, height: 800, platform: "windows", modules: NO_CORE });
  await app.press("id:open-settings");
  await app.waitFor("id:settings-width-narrow");
  expect(app.accessibility("id:settings-width-default")!.selected).toBe(true);
  await app.press("id:settings-width-narrow");
  expect(app.layout("id:settings-page-appearance")!.width).toBe(720);
  await app.press("id:settings-close");
  await app.waitUntil(() => app.layout("id:composer-card")?.width === 700);
});
