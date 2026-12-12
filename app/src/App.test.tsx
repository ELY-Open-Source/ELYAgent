import { expect, open, test } from "nsh/test";

/** A home with no core.json: Core has never started. Stubs drop an error's `code`, so the missing file comes from the real read. */
const NO_CORE = { os: { homedir: ".tmp/no-core" } };

test("without Core the sidebar says how to start it", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "windows", modules: NO_CORE });
  await app.waitFor("text:Core offline. Run ely up");
  expect(app.layout("id:sidebar")?.width).toBe(280);
  await expect(app.press("id:new-session")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.shows("id:new-session-form")).toBe(true);
  expect(app.accessibility("id:new-machine")!.disabled).toBe(true);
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
