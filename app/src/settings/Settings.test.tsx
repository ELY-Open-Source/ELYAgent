import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

test("settings switches 5 tabs with liquid tab pill, switches themes and Omarchy controls, and switches language live", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-screen");
  await app.waitFor("id:settings-appearance");

  // All 10 built-in palettes plus Omarchy follow & hook controls render when on Omarchy.
  expect(app.shows("id:theme-omarchy")).toBe(true);
  expect(app.shows("id:theme-orthographic")).toBe(true);
  expect(app.shows("id:theme-cobalt")).toBe(true);
  expect(app.shows("id:theme-carmine")).toBe(true);
  expect(app.shows("id:settings-omarchy-hook")).toBe(true);

  // Clicking a built-in palette updates active theme; toggling Omarchy hook updates hook state.
  await app.press("id:theme-cobalt");
  await app.waitFor("text:theme:cobalt");
  await app.press("role:switch[Theme-switch hook]");
  await app.waitFor("text:hook:true");
  await app.press("role:switch[Theme-switch hook]");
  await app.waitFor("text:hook:false");

  // Storage write failure displays inline error on both Appearance and Language tabs without rolling back.
  await app.press("id:toggle-fail-save");
  await app.press("id:theme-amber");
  await app.waitFor("text:theme:amber");
  await app.waitFor("text:Applied, but failed to save; will reset on restart");

  // Switching to Language tab updates locale live to Chinese and back to English, showing storage error in Chinese.
  await app.press("id:settings-tab-language");
  await app.waitFor("id:settings-language");
  await app.press("id:lang-zh-CN");
  await app.waitFor("text:设置");
  expect(app.shows("text:已生效，但保存失败，重启后恢复")).toBe(true);
  expect(app.shows("text:外观")).toBe(true);
  expect(app.shows("text:语言")).toBe(true);

  // Re-enabling storage clears the error on next save.
  await app.press("id:toggle-fail-save");
  await app.press("id:lang-zh-CN");
  await app.waitUntil(() => !app.shows("id:settings-storage-error"));

  // Returning to Appearance shows Chinese palette names and Omarchy labels.
  await app.press("id:settings-tab-appearance");
  await app.waitFor("id:settings-appearance");
  expect(app.shows("text:跟随系统主题")).toBe(true);
  expect(app.shows("text:钴蓝")).toBe(true);
  expect(app.shows("text:主题切换钩子")).toBe(true);

  // Switching back to English restores English labels live.
  await app.press("id:settings-tab-language");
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

  await app.press("id:settings-tab-workflows");
  await app.waitFor("id:slot-workflows");
  expect(app.shows("id:settings-machine")).toBe(true);

  // Single machine hides the machine selector.
  await app.press("id:toggle-single-machine");
  expect(app.shows("id:settings-machine")).toBe(false);

  // Close button triggers onClose.
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.accessibility("id:closed-count")!.label).toBe("1");
});

test("closing settings over an active session with open FloatPanel returns focus to settings trigger without ThreadHeader stealing it", async () => {
  const app = await open("./Settings.fixture.tsx", VIEW);
  await app.waitFor("id:settings-screen");

  // Close initial settings to reveal the active session with ThreadHeader and FloatPanel.
  await app.press("id:settings-close");
  await app.waitFor("text:Real Session Title");
  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-body");

  // Open settings while FloatPanel is open; hidden pane is excluded from accessibility tree and Tab order.
  await app.press("id:fixture-open-settings");
  await app.waitFor("id:settings-screen");
  expect(app.shows("id:panel-body")).toBe(false);
  expect(app.accessibility("id:hidden-probe")).toBe(null);
  for (let i = 0; i < 30; i++) {
    await app.keyboard.press("tab");
  }
  expect(app.accessibility("id:hidden-focused")!.label).toBe("0");

  // Escape closes settings (not FloatPanel) and returns focus to trigger.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-screen"));
  expect(app.shows("text:Real Session Title")).toBe(true);
  expect(app.shows("id:panel-body")).toBe(true);

  // ThreadHeader did not steal focus: pressing Enter immediately activates the focused settings trigger.
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-screen");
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
