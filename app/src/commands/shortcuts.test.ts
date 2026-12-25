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

test("T208: an earlier save that fails after a later one landed leaves no error; the last save's failure shows (V117)", async () => {
  const saves: { ok: () => void; fail: () => void }[] = [];
  const s = createShortcuts({ getItem: async () => null, setItem: () => new Promise<void>((done, fail) => saves.push({ ok: done, fail: () => fail(new Error("disk full")) })) });
  await tick();
  s.assign("pin", "mod+p");
  s.assign("archive", "mod+g");
  saves[1].ok();
  await tick();
  saves[0].fail();
  await tick();
  expect(s.error()).toBe(null);
  s.assign("pin", null);
  saves[2].fail();
  await tick();
  expect(s.error()).toBe("disk full");
});

test("T208: the send key and a command never share a keystroke: the one set last takes it, and of two stored alike the command's is reported and dropped", async () => {
  const s = createShortcuts(memory().store);
  await tick();
  expect(s.assign("pin", "mod+enter")).toBe(null);
  expect([s.setSend("mod-enter"), s.keys("pin"), s.send()]).toEqual(["pin", null, "mod-enter"]);
  expect([s.assign("new", "mod+enter"), s.keys("new"), s.send()]).toEqual([null, "mod+enter", "enter"]);
  expect(s.error()).toBe(null);

  for (const late of ["settings.shortcuts", "settings.sendKey"]) {
    const m = memory();
    m.saved.set("settings.shortcuts", JSON.stringify({ pin: "mod+enter", search: "mod+g" }));
    m.saved.set("settings.sendKey", "mod-enter");
    const stored = createShortcuts({ ...m.store, getItem: async (k) => (k === late ? tick() : Promise.resolve()).then(() => m.store.getItem(k)) });
    await tick();
    await tick();
    expect([late, stored.send(), stored.keys("pin"), stored.keys("search"), stored.error() !== null]).toEqual([late, "mod-enter", null, "mod+g", true]);
  }
});

/** A store over `saved` whose reads of the keys in `refuse` fail. */
const refusing = (saved: Map<string, string>, refuse: Set<string>) => ({ getItem: async (k: string) => (refuse.has(k) ? Promise.reject(new Error("busy")) : (saved.get(k) ?? null)), setItem: async (k: string, v: string) => void saved.set(k, v) });

test("T212: a refused read of the send key is not one of Return: a command stored with Return keeps it, in storage too, and the failure shows until a read again before the user's next change brings the key", async () => {
  const [table, refuse] = [JSON.stringify({ pin: "enter" }), new Set(["settings.sendKey"])];
  const saved = new Map([["settings.shortcuts", table], ["settings.sendKey", "mod-enter"]]);
  const s = createShortcuts(refusing(saved, refuse));
  await tick();
  expect([s.keys("pin"), s.sendError() !== null, saved.get("settings.shortcuts")]).toEqual(["enter", true, table]);
  s.setSend("enter");
  await tick();
  expect([s.send(), s.sendError() !== null, saved.get("settings.sendKey")]).toEqual(["enter", true, "mod-enter"]);
  refuse.clear();
  s.assign("new", "f3");
  await tick();
  expect([s.send(), s.sendError(), saved.get("settings.sendKey"), s.keys("new")]).toEqual(["enter", null, "enter", "f3"]);
});

test("T212: a refused read of the table is not an empty one: a change made meanwhile is not saved over it, the failure stays, and the next change reads the table again and lands on what it holds", async () => {
  const [table, refuse] = [JSON.stringify({ archive: "alt+x" }), new Set(["settings.shortcuts"])];
  const saved = new Map([["settings.shortcuts", table]]);
  const s = createShortcuts(refusing(saved, refuse));
  s.assign("pin", "f3");
  await tick();
  expect([s.keys("pin"), s.error() !== null, saved.get("settings.shortcuts")]).toEqual(["f3", true, table]);
  s.assign("new", "f4");
  await tick();
  expect([s.keys("pin"), s.keys("new"), s.error() !== null, saved.get("settings.shortcuts")]).toEqual(["f3", "f4", true, table]);
  refuse.clear();
  s.assign("search", "f6");
  await tick();
  expect([s.keys("archive"), s.error(), JSON.parse(saved.get("settings.shortcuts")!)]).toEqual(["alt+x", null, { archive: "alt+x", pin: "f3", new: "f4", search: "f6" }]);
});

test("T225: the panel tabs move to Ctrl/Cmd+Alt+digit; a stored old default moves with them, a key of the user's own stays, and one chosen since is kept", async () => {
  const load = async (stored: object) => {
    const m = memory();
    m.saved.set("settings.shortcuts", JSON.stringify(stored));
    const s = createShortcuts(m.store);
    await tick();
    return { m, s };
  };
  const tabs = (s: ReturnType<typeof createShortcuts>) => (["changes", "files", "workers", "followup"] as const).map((id) => s.keys(id));
  const now = ["mod+alt+1", "mod+alt+2", "mod+alt+3", "mod+alt+4"];
  expect(tabs((await load({})).s)).toEqual(now);
  expect(tabs((await load({ changes: "mod+1", files: "mod+2" })).s)).toEqual(now);
  expect(tabs((await load({ changes: "mod+2", files: "mod+1", workers: "f6", followup: null })).s)).toEqual(["mod+2", "mod+1", "f6", null]);
  const { m, s } = await load({ pin: "mod+3", workers: null });
  expect([s.keys("pin"), s.keys("workers"), s.error()]).toEqual(["mod+3", null, null]);
  s.assign("changes", "mod+1");
  await tick();
  const again = createShortcuts(m.store);
  await tick();
  expect([again.keys("changes"), again.keys("pin"), again.error()]).toEqual(["mod+1", "mod+3", null]);
});
