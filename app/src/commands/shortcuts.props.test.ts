import { keymap, platform, type KeyEvent } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { COMMANDS, createShortcuts, DEFAULT_KEYS, recordKey, SEND_KEYS, type CommandId, type SendKey } from "./shortcuts";

const tick = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};
const KEYS = ["mod+k", "mod+f", "mod+n", "shift+mod+k", "mod+shift+k", "ctrl+k", "f2", "F2", "mod+1", "alt+x"];
const label = (keys: string) => keymap.label(keys);

function shared(s: ReturnType<typeof createShortcuts>): string | null {
  const seen = new Map<string, CommandId>();
  for (const id of COMMANDS) {
    const k = s.keys(id);
    if (k === null) continue;
    const l = label(k);
    if (seen.has(l)) return `${seen.get(l)} and ${id} share ${l}`;
    seen.set(l, id);
  }
  return null;
}

test("I66 property: after load and after every assign no two commands share a keystroke, a bad stored entry is reported and dropped, and an assigned keystroke stays with its command", async () => {
  await forAll(200, async (rng, log) => {
    const stored: Record<string, unknown> = {};
    for (let i = rng.int(0, 5); i > 0; i--) stored[rng.pick([...COMMANDS, "nope"])] = rng.pick<unknown>([...KEYS, null, 0, "bad+++"]);
    const saved = new Map([["settings.shortcuts", JSON.stringify(stored)]]);
    const s = createShortcuts({ getItem: async (k) => saved.get(k) ?? null, setItem: async (k, v) => void saved.set(k, v) });
    await tick();
    log.push(`load ${JSON.stringify(stored)}`);
    expect(shared(s)).toBe(null);
    const held = new Map<string, CommandId>();
    const want = new Map<CommandId, string | null>();
    let bad = Object.keys(stored).some((id) => !(COMMANDS as readonly string[]).includes(id));
    for (const id of COMMANDS) {
      if (!(id in stored)) continue;
      const k = stored[id];
      // The panel tab's default from before digits went to sessions: it moves to the new one.
      if (id === "changes" && k === "mod+1") continue;
      if (k !== null && (typeof k !== "string" || k === "bad+++")) bad = true;
      else if (k !== null && held.has(label(k))) bad = true;
      else {
        if (k !== null) held.set(label(k), id);
        want.set(id, k);
      }
    }
    for (const id of COMMANDS) {
      const d = DEFAULT_KEYS[id];
      if (!want.has(id)) want.set(id, d !== null && held.has(label(d)) ? null : d);
    }
    expect(COMMANDS.map((id) => [id, s.keys(id)])).toEqual(COMMANDS.map((id) => [id, want.get(id)]));
    expect(s.error() !== null).toBe(bad);
    for (let step = 0; step < 12; step++) {
      const id = rng.pick(COMMANDS);
      const next = rng.int(0, 4) === 0 ? null : rng.pick(KEYS);
      const before = COMMANDS.map((c) => s.keys(c));
      const from = s.assign(id, next);
      log.push(`assign ${id} ${next} -> ${from}`);
      expect(s.keys(id)).toBe(next);
      expect(shared(s)).toBe(null);
      COMMANDS.forEach((c, i) => {
        if (c !== id && c !== from) expect(s.keys(c)).toBe(before[i]);
      });
      if (from !== null) expect(label(before[COMMANDS.indexOf(from)]!)).toBe(label(next!));
    }
    await tick();
    const again = createShortcuts({ getItem: async (k) => saved.get(k) ?? null, setItem: async () => {} });
    await tick();
    for (const c of COMMANDS) expect(again.keys(c)).toBe(s.keys(c));
  });
}, 120_000);

const CODES = ["KeyA", "KeyK", "KeyQ", "KeyW", "KeyH", "Tab", "F4", "Digit3", "F5", "F24", "Enter", "Tab", "Space", "Minus", "Equal", "Comma", "ArrowUp", "Backspace", "Escape", "ShiftLeft", "IntlRo", ""];

test("I66 property: recording takes a keystroke only with a modifier or as F1-F24, Shift alone only on a key that types no character, and refuses one the system reserves", async () => {
  const apple = platform.os === "macos" || platform.os === "ios";
  await forAll(1500, (rng, log) => {
    const code = rng.pick(CODES);
    const key = code === "ShiftLeft" ? "Shift" : code === "" ? rng.pick(["q", "F3", "Dead"]) : code.startsWith("Key") ? code.slice(3).toLowerCase() : code;
    const modifiers = { control: rng.bool(), alt: rng.int(0, 3) === 0, shift: rng.bool(), platform: rng.int(0, 3) === 0, altGraph: false };
    const e = { key, code, modifiers, repeat: false, defaultPrevented: false, timestamp: 0, cancelled: false } as KeyEvent;
    const got = recordKey(e);
    log.push(JSON.stringify({ code, key, modifiers }), JSON.stringify(got));
    const binds = (keys: string) => {
      try {
        keymap.bind(keys, () => {})();
        return true;
      } catch {
        return false;
      }
    };
    if ("error" in got && got.error === "reserved") expect(binds(got.keys)).toBe(false);
    if (!("keys" in got) || "error" in got) return;
    expect(binds(got.keys)).toBe(true);
    const parts = got.keys.split("+");
    const last = parts[parts.length - 1];
    const mods = parts.slice(0, -1);
    expect(() => label(got.keys)).not.toThrow();
    const typed = last.length === 1 || ["space", "minus", "plus"].includes(last);
    expect(/^f([1-9]|1[0-9]|2[0-4])$/.test(last) || mods.some((m) => m !== "shift") || (mods.includes("shift") && !typed)).toBe(true);
    expect(mods.includes("mod")).toBe(apple ? modifiers.platform : modifiers.control);
  });
});

test("I81 send key property: reads and saves settle in any order; the shown key is the last chosen one, else the stored one, else enter; a read that is refused is asked for again with the next change and nothing is saved before one brings the stored value; its error is the last read's refusal until then, else the last save's failure, else the bad value's; the table's saves never set or clear it, and its saves never set or clear the table's error", async () => {
  await forAll(300, async (rng, log) => {
    const pending: { label: string; settle: (ok: boolean) => void }[] = [];
    const stored = rng.pick<string | null>([null, "enter", "mod-enter", "space"]);
    let tableOk = true;
    const store = {
      getItem: (k: string) =>
        k === "settings.sendKey"
          ? new Promise<string | null>((done, fail) => pending.push({ label: "read", settle: (ok) => (ok ? done(stored) : fail(new Error("read failed"))) }))
          : Promise.resolve(null),
      setItem: (k: string, v: string) => {
        if (k !== "settings.sendKey") return tableOk ? Promise.resolve() : Promise.reject(new Error("table save failed"));
        return new Promise<void>((done, fail) => pending.push({ label: `save ${v}`, settle: (ok) => (ok ? done() : fail(new Error("save failed"))) }));
      },
    };
    const s = createShortcuts(store);
    let chosen: SendKey | null = null;
    let state = "out" as "out" | "ok" | "refused";
    let [refused, saved, saveFailed] = [false, false, false];
    let lastSave: { label: string; settle: (ok: boolean) => void } | null = null;
    /** A change asks for a refused read again; a choice made once the value came is saved. */
    const changed = (choice: boolean) => {
      if (state === "refused") state = "out";
      else if (state === "ok" && choice) [saved, saveFailed, lastSave] = [true, false, pending.findLast((p) => p.label !== "read")!];
    };
    let read: SendKey | null = null;
    let tableFailed = false;
    for (let step = 0; step < 14; step++) {
      const op = rng.int(0, 4);
      if (op === 0 || op === 1) {
        const next = op === 1 ? "enter" : rng.pick(SEND_KEYS);
        if (op === 1) {
          tableOk = rng.bool();
          s.reset();
          tableFailed = !tableOk;
        } else s.setSend(next);
        log.push(op === 1 ? `reset (table ${tableOk ? "ok" : "fails"})` : `choose ${next}`);
        chosen = next;
        changed(true);
      } else if (op === 2) {
        const id = rng.pick(COMMANDS);
        tableOk = rng.bool();
        log.push(`assign ${id} (${tableOk ? "ok" : "fails"})`);
        s.assign(id, rng.pick([null, "mod+k", "f2"]));
        tableFailed = !tableOk;
        changed(false);
      } else if (pending.length) {
        const [p] = pending.splice(rng.int(0, pending.length - 1), 1);
        const ok = rng.bool();
        log.push(`${p.label} ${ok ? "ok" : "fails"}`);
        p.settle(ok);
        if (p.label === "read") {
          await tick();
          if (!ok) [state, refused] = ["refused", true];
          else {
            state = "ok";
            if (stored !== null && stored !== "space") read = stored as SendKey;
            if (chosen !== null) changed(true);
          }
        } else if (p === lastSave && !ok) saveFailed = true;
      }
      await tick();
      expect(s.send()).toBe(chosen ?? read ?? "enter");
      expect(s.sendError() !== null).toBe(state !== "ok" ? refused : saved ? saveFailed : stored === "space");
      expect(pending.filter((p) => p.label === "read").length).toBe(state === "out" ? 1 : 0);
      expect(s.error() !== null).toBe(tableFailed);
    }
  });
}, 120_000);
