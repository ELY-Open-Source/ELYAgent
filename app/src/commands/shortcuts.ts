import { cleanup, effect, keymap, platform, signal, Storage, type KeyEvent, type StorageModule, type SubmitBehavior } from "nsh";
import { failureText } from "../panel/files";

/** Every command the palette lists, in its order; settings pages are `page:<tab>`, but General keeps `page:language`, the id saved keystrokes name. */
export const COMMANDS = [
  "palette",
  "new",
  "automations",
  "search",
  "settings",
  "panel",
  "changes",
  "files",
  "workers",
  "followup",
  "stop",
  "continue",
  "rename",
  "pin",
  "archive",
  "delete",
  "page:connection",
  "page:agents",
  "page:workflows",
  "page:mcp",
  "page:skills",
  "page:appearance",
  "page:language",
  "page:shortcuts",
] as const;
export type CommandId = (typeof COMMANDS)[number];

export const DEFAULT_KEYS: Readonly<Record<CommandId, string | null>> = {
  palette: "mod+k",
  new: "mod+n",
  automations: null,
  search: "mod+f",
  settings: "mod+,",
  panel: "mod+j",
  changes: "mod+1",
  files: "mod+2",
  workers: "mod+3",
  followup: "mod+4",
  stop: "mod+.",
  continue: null,
  rename: "f2",
  pin: null,
  archive: null,
  delete: null,
  "page:connection": null,
  "page:agents": null,
  "page:workflows": null,
  "page:mcp": null,
  "page:skills": null,
  "page:appearance": null,
  "page:language": null,
  "page:shortcuts": null,
};

const KEY = "settings.shortcuts";
const SEND_KEY = "settings.sendKey";
/** The keys that send a message: Return, or Control / Command with Return. */
export type SendKey = "enter" | "mod-enter";
export const SEND_KEYS: readonly SendKey[] = ["enter", "mod-enter"];
const stroke = (k: SendKey) => (k === "enter" ? "enter" : "mod+enter");
export const sendLabel = (k: SendKey) => keymap.label(stroke(k));
/** Two keystroke texts name the same keys here when this platform labels them alike (`F2` and `f2`, `shift+mod+k` and `mod+shift+k`). */
const same = (a: string, b: string) => keymap.label(a) === keymap.label(b);

const NAMED: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "minus",
  Equal: "plus",
  Space: "space",
  Enter: "enter",
  Tab: "tab",
  Delete: "delete",
  Backspace: "backspace",
  Insert: "insert",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS", "AltGraph"]);

/** What a key press means while a shortcut records: a keystroke, cancel, clear, a press to wait past (a lone modifier), or why it cannot be one. */
export type Recorded = { keys: string } | { cancel: true } | { clear: true } | { wait: true } | { error: "modifier" } | { error: "reserved"; keys: string };

/** Reads a key press as NSH keystroke text: the key from its US-layout position, `mod` for Command on Apple platforms and Control elsewhere. */
export function recordKey(e: KeyEvent): Recorded {
  const m = e.modifiers;
  const plain = !m.control && !m.alt && !m.shift && !m.platform;
  if (MODIFIER_KEYS.has(e.key)) return { wait: true };
  if (plain && e.key === "Escape") return { cancel: true };
  if (plain && (e.key === "Backspace" || e.key === "Delete")) return { clear: true };
  const code = e.code;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase();
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code.toLowerCase();
  else if (NAMED[code]) key = NAMED[code];
  else if (code === "" && e.key.length === 1) key = e.key.toLowerCase();
  else if (code === "" && /^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) key = e.key.toLowerCase();
  if (key === null) return { error: "modifier" };
  const apple = platform.os === "macos" || platform.os === "ios";
  const parts: string[] = [];
  if (apple ? m.platform : m.control) parts.push("mod");
  if (apple && m.control) parts.push("ctrl");
  if (!apple && m.platform) parts.push("win");
  if (m.alt) parts.push("alt");
  if (m.shift) parts.push("shift");
  const typed = key.length === 1 || key === "space" || key === "minus" || key === "plus";
  if (!/^f\d+$/.test(key) && !parts.some((p) => p !== "shift" || !typed)) return { error: "modifier" };
  const keys = [...parts, key].join("+");
  try {
    keymap.bind(keys, () => {})();
  } catch (e) {
    console.warn(`shortcuts: ${keys} cannot be bound: ${e}`);
    return { error: "reserved", keys };
  }
  return { keys };
}

/** The shortcut table: defaults with the user's changes over them, stored as `{ command: keystroke | null }`. */
export function createShortcuts(store: Pick<StorageModule, "getItem" | "setItem"> = Storage) {
  const changes = signal<Partial<Record<CommandId, string | null>>>({});
  const error = signal<string | null>(null);
  /** The command whose keystroke the settings page records now; the app's bindings rest meanwhile. */
  const recording = signal<CommandId | null>(null);
  /** The keystrokes the app could not bind, by command, with the reason. */
  const broken = signal<Partial<Record<CommandId, string>>>({});
  const send = signal<SendKey>("enter");
  /** Why the send key could not be read or saved; kept apart from the table's error. */
  const sendError = signal<string | null>(null);
  let sendSeq = 0;
  let saveSeq = 0;
  /** Logs a failure and shows it unless a save began after `seq`. */
  const fail = (what: string, e: unknown, seq = 0) => {
    console.error(`shortcuts: ${what} failed: ${e}`);
    if (seq === saveSeq) error.set(failureText(e));
  };
  /** The command that holds the send key's keystroke. */
  const clash = () => COMMANDS.find((id) => keys(id) !== null && same(keys(id)!, stroke(send())));
  /** After a read: a command stored with the send key's keystroke loses it, and that is reported. */
  const dropClash = () => {
    const id = clash();
    if (!id) return;
    fail(`reading the shortcut of ${id}`, new Error(`${keys(id)} is the send key's`), saveSeq);
    changes.set({ ...changes(), [id]: null });
  };

  void store.getItem(KEY).then(
    (raw) => {
      if (raw === null || saveSeq > 0) return;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${KEY} is not an object`);
      const next: Partial<Record<CommandId, string | null>> = {};
      for (const [id, keys] of Object.entries(parsed)) {
        try {
          if (!(COMMANDS as readonly string[]).includes(id) || (keys !== null && typeof keys !== "string")) throw new Error(`${KEY} has ${id}: ${JSON.stringify(keys)}`);
          if (keys !== null) keymap.label(keys);
          next[id as CommandId] = keys;
        } catch (e) {
          fail(`reading the shortcut of ${id}`, e);
        }
      }
      const owner = new Map<string, CommandId>();
      for (const id of COMMANDS) {
        const k = next[id];
        if (k == null) continue;
        const held = [...owner.keys()].find((o) => same(o, k));
        if (held === undefined) owner.set(k, id);
        else {
          fail(`reading the shortcut of ${id}`, new Error(`${k} is ${owner.get(held)}'s`));
          delete next[id];
        }
      }
      for (const id of COMMANDS) {
        const d = DEFAULT_KEYS[id];
        if (!(id in next) && d !== null && [...owner.keys()].some((o) => same(o, d))) next[id] = null;
      }
      changes.set(next);
      dropClash();
    },
    (e: unknown) => fail("reading the shortcuts", e),
  ).catch((e: unknown) => fail("reading the shortcuts", e));

  const failSend = (what: string, seq: number, e: unknown) => {
    console.error(`shortcuts: ${what} failed: ${e}`);
    if (seq === sendSeq) sendError.set(failureText(e));
  };
  void store.getItem(SEND_KEY).then(
    (raw) => {
      if (raw === null || sendSeq > 0) return;
      if (!(SEND_KEYS as readonly string[]).includes(raw)) throw new Error(`${SEND_KEY} is ${JSON.stringify(raw)}`);
      send.set(raw as SendKey);
      dropClash();
    },
    (e: unknown) => failSend("reading the send key", 0, e),
  ).catch((e: unknown) => failSend("reading the send key", 0, e));

  /** Chooses the send key; the command that had its keystroke loses it and is returned. */
  const setSend = (next: SendKey): CommandId | null => {
    const seq = ++sendSeq;
    send.set(next);
    sendError.set(null);
    store.setItem(SEND_KEY, next).catch((e: unknown) => failSend("saving the send key", seq, e));
    const from = clash();
    if (from) save({ ...changes(), [from]: null });
    return from ?? null;
  };

  const keys = (id: CommandId): string | null => {
    const c = changes();
    return id in c ? c[id]! : DEFAULT_KEYS[id];
  };

  const save = (next: Partial<Record<CommandId, string | null>>) => {
    const seq = ++saveSeq;
    changes.set(next);
    error.set(null);
    store.setItem(KEY, JSON.stringify(next)).catch((e: unknown) => fail("saving the shortcuts", e, seq));
  };

  /** Binds `id` to `next` (null clears it); the command that had `next` loses it and is returned; the send key, when it had it, goes back to Return. */
  const assign = (id: CommandId, next: string | null): CommandId | null => {
    const updated = { ...changes(), [id]: next };
    const from = next === null ? undefined : COMMANDS.find((other) => other !== id && keys(other) !== null && same(keys(other)!, next));
    if (from) updated[from] = null;
    save(updated);
    if (next !== null && send() === "mod-enter" && same(next, stroke("mod-enter"))) setSend("enter");
    return from ?? null;
  };

  const reset = () => {
    save({});
    setSend("enter");
  };

  return { keys, assign, reset, error, recording, broken, send, setSend, sendError };
}

export type Shortcuts = ReturnType<typeof createShortcuts>;

/** What return does in a message input for `mode` (null: no hardware keyboard, it types a line break); binds Ctrl/Cmd+Return to `send` while `focused`. */
export function sendKeys(mode: () => SendKey | null, focused: () => boolean, send: () => void): () => SubmitBehavior {
  effect(() => {
    if (focused() && mode() === "mod-enter") cleanup(keymap.bind("mod+enter", () => send(), { when: "always", overFocused: true }));
  });
  return () => (mode() === "enter" ? "submit" : "newline");
}
