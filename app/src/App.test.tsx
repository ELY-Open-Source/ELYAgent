import { expect, open, test } from "nsh/test";

/** A home with no core.json: Core has never started. Stubs drop an error's `code`, so the missing file comes from the real read. */
const NO_CORE = { os: { homedir: ".tmp/no-core" } };

test("without Core the sidebar says how to start it", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("text:Core offline. Run ely up");
  expect(app.layout("id:sidebar")?.width).toBe(280);
  await expect(app.press("id:new-session")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.accessibility("id:thread-title")!.label).toBe("New session");
  expect(app.shows("id:new-machine")).toBe(false);
  expect(app.accessibility("id:new-dir")!.disabled).toBe(true);
  expect(app.shows("id:composer")).toBe(true);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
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

test("closing the window hides it and keeps the app running; a reopen shows it again", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:conn");
  await app.window("main").pressClose();
  expect(app.window("main").state()!.visible).toBe(false);
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("main").state()!.visible).toBe(true);
  expect(app.window("main").state()!.focused).toBe(true);
});

/** The main column stacks the title, the thread and the input card, the card at the bottom, centered and at most 720 wide. */
function expectColumn(app: Awaited<ReturnType<typeof open>>) {
  const thread = app.layout("id:thread")!;
  const header = app.layout("id:thread-header")!;
  const card = app.layout("id:composer-card")!;
  expect([header.x, header.y, header.width]).toEqual([thread.x, thread.y, thread.width]);
  expect(card.y).toBeGreaterThan(header.y + header.height);
  expect(card.width).toBe(Math.min(720, thread.width - 32));
  expect(card.x + card.width / 2).toBe(thread.x + thread.width / 2);
  expect(thread.y + thread.height - (card.y + card.height)).toBe(16);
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

test("settings opens from the sidebar, switches language live across UI and tray, and Escape closes and restores focus", async () => {
  const trays: { icon: { url: string }; tooltip: string; menu: { label: string; role?: string }[] }[] = [];
  const app = await open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "windows",
    modules: { ...NO_CORE, "nsh/desktop": { "Tray.set": (options: (typeof trays)[number]) => void trays.push(options) } },
  });
  await app.waitFor("id:open-settings");
  await app.type("id:composer-input", "keep this draft");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  expect(app.shows("id:composer")).toBe(false);

  await app.press("id:settings-tab-language");
  await app.waitFor("id:lang-zh-CN");
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:Core 未运行，执行 ely up");
  expect(trays[trays.length - 1].menu).toEqual([{ label: "打开" }, { label: "退出", role: "quit" }]);

  // Escape closes Settings, keeps unsent composer text intact, and returns focus to the sidebar gear button.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("id:composer")).toBe(true);
  expect(app.shows("text:keep this draft")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-screen");
});

test("Escape takes the newest of Settings and the sidebar search: Settings opened over the search closes first unless the search field has the focus, and a search opened over Settings goes first", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("id:conn");
  await app.press("id:search");
  await app.type("id:search-input", "x");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("id:search-input")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));

  await app.press("id:search");
  await app.type("id:search-input", "x");
  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.type("id:search-input", "y");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  expect(app.shows("id:settings-screen")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));

  await app.press("id:open-settings");
  await app.waitFor("id:settings-screen");
  await app.press("id:search");
  await app.type("id:search-input", "x");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  expect(app.shows("id:settings-screen")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
});
