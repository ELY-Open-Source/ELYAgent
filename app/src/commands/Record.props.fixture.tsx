import { keymap, mount, platform, Text, View, type KeyEvent } from "nsh";
import { COMMANDS, DEFAULT_KEYS, recordKey } from "./shortcuts";

/** Keys that type no character, and ones that do, as `code` to NSH's name. */
const PLAIN: [string, string][] = [["Enter", "enter"], ["Tab", "tab"], ["Backspace", "backspace"], ["Delete", "delete"], ["Insert", "insert"], ["Home", "home"], ["End", "end"], ["PageUp", "pageup"], ["PageDown", "pagedown"], ["ArrowUp", "up"], ["ArrowDown", "down"], ["ArrowLeft", "left"], ["ArrowRight", "right"]];
const F: [string, string][] = Array.from({ length: 24 }, (_, i) => [`F${i + 1}`, `f${i + 1}`]);
const TYPED: [string, string][] = [
  ...Array.from("abcdefghijklmnopqrstuvwxyz", (c): [string, string] => [`Key${c.toUpperCase()}`, c]),
  ...Array.from("0123456789", (c): [string, string] => [`Digit${c}`, c]),
  ["Space", "space"], ["Minus", "minus"], ["Equal", "plus"], ["Comma", ","], ["Period", "."], ["Slash", "/"], ["Backslash", "\\"], ["Semicolon", ";"], ["Quote", "'"], ["Backquote", "`"], ["BracketLeft", "["], ["BracketRight", "]"],
];
/** Records every key with every set of modifiers on the platform the test names, and says what came out wrong and which were refused as the system's. */
function check() {
  const apple = platform.os === "macos";
  const wrong: string[] = [];
  const reserved: string[] = [];
  let [cases, taken] = [0, 0];
  for (const [kind, keys] of [["plain", PLAIN], ["f", F], ["typed", TYPED]] as const)
    for (const [code, name] of keys)
      for (let set = 0; set < 16; set++) {
        cases++;
        const [control, alt, shift, meta] = [1, 2, 4, 8].map((bit) => (set & bit) !== 0);
        const key = kind !== "typed" ? code : name === "space" ? " " : name;
        const got = recordKey({ key, code, modifiers: { control, alt, shift, platform: meta, altGraph: false }, repeat: false, defaultPrevented: false, timestamp: 0, cancelled: false } as KeyEvent);
        const want = [...[(apple ? meta : control) && "mod", apple && control && "ctrl", !apple && meta && "win", alt && "alt", shift && "shift"].filter(Boolean), name].join("+");
        const counts = control || alt || meta || kind === "f" || (shift && kind === "plain");
        const right =
          set === 0 && (code === "Backspace" || code === "Delete") ? "clear" in got
          : !counts ? "error" in got && got.error === "modifier"
          : "keys" in got && got.keys === want;
        if (counts) "error" in got ? reserved.push(want) : taken++;
        if (!right) wrong.push(`${want}: ${JSON.stringify(got)}`);
      }
  const labels = COMMANDS.flatMap((id) => (DEFAULT_KEYS[id] === null ? [] : [keymap.label(DEFAULT_KEYS[id]!)]));
  if (new Set(labels).size !== labels.length) wrong.push(`defaults meet: ${labels}`);
  return { os: platform.os, cases, taken, reserved, wrong: wrong.slice(0, 5) };
}

mount(() => (
  <View>
    <Text testID="found" accessibilityLabel={JSON.stringify(check())}>found</Text>
  </View>
));
