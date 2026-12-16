import { platform, type KeyEvent } from "nsh";
import { expect, test } from "nsh/test";
import { createShortcuts, DEFAULT_KEYS, recordKey } from "./shortcuts";

const apple = platform.os === "macos" || platform.os === "ios";
const press = (code: string, key: string, mods: Partial<KeyEvent["modifiers"]> = {}): KeyEvent =>
  ({ key, code, modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false, ...mods }, repeat: false, defaultPrevented: false, timestamp: 0, cancelled: false }) as KeyEvent;
const primary = apple ? { platform: true } : { control: true };

test("recordKey reads the US-layout key with mod for the platform's command key", () => {
  expect(recordKey(press("KeyK", "k", primary))).toEqual({ keys: "mod+k" });
  expect(recordKey(press("KeyY", "Y", { ...primary, shift: true }))).toEqual({ keys: "mod+shift+y" });
  expect(recordKey(press("Comma", ",", primary))).toEqual({ keys: "mod+," });
  expect(recordKey(press("Digit3", "#", { alt: true, shift: true }))).toEqual({ keys: "alt+shift+3" });
  expect(recordKey(press("F7", "F7"))).toEqual({ keys: "f7" });
  expect(recordKey(press("KeyA", "a"))).toEqual({ error: "modifier" });
  expect(recordKey(press("KeyA", "A", { shift: true }))).toEqual({ error: "modifier" });
  expect(recordKey(press("Enter", "Enter", { shift: true }))).toEqual({ keys: "shift+enter" });
  expect(recordKey(press("Backspace", "Backspace", primary))).toEqual({ keys: "mod+backspace" });
  expect(recordKey(press("Escape", "Escape"))).toEqual({ cancel: true });
  expect(recordKey(press("Backspace", "Backspace"))).toEqual({ clear: true });
  expect(recordKey(press("ShiftLeft", "Shift", { shift: true }))).toEqual({ wait: true });
});

const tick = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

function memory() {
  const saved = new Map<string, string>();
  return { saved, store: { getItem: async (k: string) => saved.get(k) ?? null, setItem: async (k: string, v: string) => void saved.set(k, v) } };
}

test("assigning a keystroke takes it from the command that had it, the table persists, and reset restores the defaults", async () => {
  const m = memory();
  const s = createShortcuts(m.store);
  await tick();
  expect(s.keys("palette")).toBe(DEFAULT_KEYS.palette);
  expect(s.assign("pin", "mod+k")).toBe("palette");
  expect(s.keys("pin")).toBe("mod+k");
  expect(s.keys("palette")).toBe(null);
  expect(s.assign("new", null)).toBe(null);
  await tick();
  const again = createShortcuts(m.store);
  await tick();
  expect(again.keys("pin")).toBe("mod+k");
  expect(again.keys("new")).toBe(null);
  again.reset();
  await tick();
  expect(again.keys("palette")).toBe("mod+k");
  expect(m.saved.get("settings.shortcuts")).toBe("{}");
});

test("a stored entry that does not parse is reported and dropped, and the other entries stay", async () => {
  const m = memory();
  m.saved.set("settings.shortcuts", JSON.stringify({ nope: "mod+q", new: "not-a-keystroke", search: "mod+g" }));
  const s = createShortcuts(m.store);
  await tick();
  expect(s.error()).not.toBe(null);
  expect(s.keys("new")).toBe("mod+n");
  expect(s.keys("search")).toBe("mod+g");
});
