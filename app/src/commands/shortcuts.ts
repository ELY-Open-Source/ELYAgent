import { batch, cleanup, effect, keymap, platform, signal, Storage, type KeyEvent, type StorageModule, type SubmitBehavior } from "nsh";
import { failureText } from "../panel/files";

/** Every command the palette lists, in its order; settings pages are `page:<tab>`, but General keeps `page:language`, the id saved keystrokes name. */
export const COMMANDS = [
  "palette",
  "new",
  "automations",
  "search",
  "next_session",
  "previous_session",
  "back",
  "forward",
  "settings",
  "sidebar",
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
  "export",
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
  next_session: "ctrl+tab",
  previous_session: "ctrl+shift+tab",
  back: platform.os === "macos" ? "mod+[" : "alt+left",
  forward: platform.os === "macos" ? "mod+]" : "alt+right",
  settings: "mod+,",
  sidebar: "mod+b",
  panel: "mod+j",
  changes: "mod+alt+1",
  files: "mod+alt+2",
  workers: "mod+alt+3",
  followup: "mod+alt+4",
  stop: "mod+.",
  continue: null,
  rename: "f2",
  pin: null,
  archive: null,
  export: null,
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

/** The panel tabs' defaults before digits went to the sidebar's sessions. */
const OLD_TABS: Partial<Record<CommandId, string>> = { changes: "mod+1", files: "mod+2", workers: "mod+3", followup: "mod+4" };

const KEY = "settings.shortcuts";
/** In the stored table: a tab holding its old default got it from the user since. */
const JUMP = "jump";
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
type Recorded = { keys: string } | { cancel: true } | { clear: true } | { wait: true } | { error: "modifier" } | { error: "reserved"; keys: string };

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

type Table = Partial<Record<CommandId, string | null>>;

/** The shortcut table: defaults with the user's changes over them, stored as `{ command: keystroke | null }`. */
export function createShortcuts(store: Pick<StorageModule, "getItem" | "setItem"> = Storage) {
  const changes = signal<Table>({});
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
  /** The command that holds a keystroke; the send key's is `clash`. */
  const holder = (stroke: string, but?: CommandId) => COMMANDS.find((id) => id !== but && keys(id) !== null && same(keys(id)!, stroke));
  const clash = () => holder(stroke(send()));
  /** Once both are read: a command stored with the send key's keystroke loses it, in storage too, and that is reported. */
  const dropClash = () => {
    const id = clash();
    if (!id) return;
    const why = new Error(`${keys(id)} is the send key's`);
    changes.set({ ...changes(), [id]: null });
    saveTable();
    fail(`reading the shortcut of ${id}`, why, saveSeq);
  };

  /** What storage held, each once a read brought it: a refused read brings nothing, and a part no read brought is not written. */
  const read: { table?: Table; send?: SendKey } = {};
  /** One change of the user's: makes it, and tells which parts it touched and the command that lost its keystroke. */
  type Change = () => { table: boolean; send: boolean; from: CommandId | null };
  /** The changes made before reads brought both parts: they are made again over what the reads bring, so neither when nor in which order those land shows. */
  let early: Change[] | null = [];
  /** The reads that were refused, each run again with the user's next change. */
  const refused = new Set<() => void>();
  const save = (touched: { table: boolean; send: boolean }) => {
    if (touched.table && read.table !== undefined) saveTable();
    if (touched.send && read.send !== undefined) saveSend();
  };
  const landed = () =>
    batch(() => {
      const whole = read.table !== undefined && read.send !== undefined;
      changes.set(read.table ?? {});
      send.set(read.send ?? "enter");
      if (whole) dropClash();
      const made = early!.map((change) => change());
      if (whole) early = null;
      save({ table: made.some((m) => m.table), send: made.some((m) => m.send) });
    });
  const load = (key: string, bring: (raw: string | null) => void, fail: (e: unknown) => void) =>
    void store.getItem(key).then(
      (raw) => {
        bring(raw);
        landed();
      },
      (e: unknown) => {
        fail(e);
        refused.add(() => load(key, bring, fail));
      },
    );

  const readTable = (raw: string | null): Table => {
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${KEY} is not an object`);
    const next: Table = {};
    const { [JUMP]: jump, ...entries } = parsed as Record<string, unknown>;
    for (const [id, keys] of Object.entries(entries)) {
      const old = OLD_TABS[id as CommandId];
      if (!jump && old && keys === old) continue;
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
    return next;
  };
  const failTable = (e: unknown) => fail("reading the shortcuts", e);
  load(
    KEY,
    (raw) => {
      error.set(null);
      read.table = {};
      try {
        read.table = readTable(raw);
      } catch (e) {
        failTable(e);
      }
    },
    failTable,
  );

  const failSend = (what: string, seq: number, e: unknown) => {
    console.error(`shortcuts: ${what} failed: ${e}`);
    if (seq === sendSeq) sendError.set(failureText(e));
  };
  const readSend = (raw: string | null): SendKey => {
    if (raw === null) return "enter";
    if (!(SEND_KEYS as readonly string[]).includes(raw)) throw new Error(`${SEND_KEY} is ${JSON.stringify(raw)}`);
    return raw as SendKey;
  };
  const failRead = (e: unknown) => failSend("reading the send key", 0, e);
  load(
    SEND_KEY,
    (raw) => {
      sendError.set(null);
      read.send = "enter";
      try {
        read.send = readSend(raw);
      } catch (e) {
        failRead(e);
      }
    },
    failRead,
  );

  const keys = (id: CommandId): string | null => {
    const c = changes();
    return id in c ? c[id]! : DEFAULT_KEYS[id];
  };

  const saveTable = () => {
    const seq = ++saveSeq;
    error.set(null);
    const own = changes();
    const chosen = COMMANDS.some((id) => OLD_TABS[id] !== undefined && own[id] === OLD_TABS[id]);
    store.setItem(KEY, JSON.stringify(chosen ? { ...own, [JUMP]: true } : own)).catch((e: unknown) => fail("saving the shortcuts", e, seq));
  };
  const saveSend = () => {
    const seq = ++sendSeq;
    sendError.set(null);
    store.setItem(SEND_KEY, send()).catch((e: unknown) => failSend("saving the send key", seq, e));
  };

  const takeSend = (next: SendKey): CommandId | null => {
    send.set(next);
    const from = clash();
    if (from) changes.set({ ...changes(), [from]: null });
    return from ?? null;
  };
  const takeKeys = (id: CommandId, next: string | null): CommandId | null => {
    const from = next === null ? undefined : holder(next, id);
    changes.set({ ...changes(), [id]: next, ...(from ? { [from]: null } : {}) });
    const gave = next !== null && send() === "mod-enter" && same(next, stroke("mod-enter")) ? takeSend("enter") : null;
    return from ?? gave;
  };
  const takeDefaults = () => {
    changes.set({});
    send.set("enter");
  };

  const make = (change: Change): CommandId | null => {
    const made = change();
    early?.push(change);
    save(made);
    const again = [...refused];
    refused.clear();
    for (const run of again) run();
    return made.from;
  };

  /** Chooses the send key; the command that had its keystroke loses it and is returned. */
  const setSend = (next: SendKey): CommandId | null =>
    make(() => {
      const from = takeSend(next);
      return { table: from !== null, send: true, from };
    });

  /** Binds `id` to `next` (null clears it); the command that had `next` loses it and is returned; the send key, when it had it, goes back to Return, which a command that had that loses. */
  const assign = (id: CommandId, next: string | null): CommandId | null =>
    make(() => {
      const was = send();
      const from = takeKeys(id, next);
      return { table: true, send: send() !== was, from };
    });

  const reset = () => void make(() => (takeDefaults(), { table: true, send: true, from: null }));

  return { keys, holder, assign, reset, error, recording, broken, send, setSend, sendError };
}

export type Shortcuts = ReturnType<typeof createShortcuts>;

/** What return does in a message input for `mode` (null: no hardware keyboard, it types a line break); binds Ctrl/Cmd+Return to `send` while `focused`. */
export function sendKeys(mode: () => SendKey | null, focused: () => boolean, send: () => void): () => SubmitBehavior {
  effect(() => {
    if (focused() && mode() === "mod-enter") cleanup(keymap.bind("mod+enter", () => send(), { when: "always", overFocused: true }));
  });
  return () => (mode() === "enter" ? "submit" : "newline");
}
