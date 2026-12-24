import { keymap, mount, platform, signal, Text, View } from "nsh";
import { COMMANDS, createShortcuts, DEFAULT_KEYS } from "./shortcuts";

const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const DEFAULTS = COMMANDS.map((id) => DEFAULT_KEYS[id]);
const FREE = "alt+x";
const loaded = async (stored: Record<string, unknown>) => {
  const s = createShortcuts({ getItem: async (k) => (k === "settings.shortcuts" ? JSON.stringify(stored) : null), setItem: async () => {} });
  await settle();
  return s;
};
const table = (s: ReturnType<typeof createShortcuts>) => COMMANDS.map((id) => s.keys(id));
/** No keystroke twice, by this platform's labels. */
const apart = (keys: (string | null)[]) => {
  const labels = keys.flatMap((k) => (k === null ? [] : [keymap.label(k)]));
  return new Set(labels).size === labels.length;
};

/** Stores and assigns every pairing on the platform the test names, and says what came out wrong. */
async function check() {
  const wrong: string[] = [];
  const hold = (at: string, got: unknown, want: unknown) => JSON.stringify(got) !== JSON.stringify(want) && wrong.push(`${at}: ${JSON.stringify(got)}`);
  hold("defaults", apart([...DEFAULTS]), true);
  let [pairs, assigned] = [0, 0];
  for (const [i, a] of COMMANDS.entries()) {
    await new Promise((done) => setTimeout(done, 0));
    for (const b of COMMANDS.slice(i + 1)) {
      pairs++;
      const s = await loaded({ [b]: FREE, [a]: FREE });
      hold(`${a} and ${b}`, [table(s), s.error() !== null], [COMMANDS.map((id) => (id === a ? FREE : DEFAULT_KEYS[id])), true]);
    }
    for (const k of new Set([...DEFAULTS, FREE, null])) {
      assigned++;
      const want = COMMANDS.map((id) => (id === a ? k : k !== null && DEFAULT_KEYS[id] === k ? null : DEFAULT_KEYS[id]));
      const s = await loaded({ [a]: k });
      hold(`${a} stored ${k}`, [table(s), s.error()], [want, null]);
      const t = await loaded({});
      const gave = COMMANDS.find((id) => id !== a && k !== null && DEFAULT_KEYS[id] === k) ?? null;
      hold(`${a} given ${k}`, [t.assign(a, k), table(t), apart(table(t))], [gave, want, true]);
    }
  }
  return { os: platform.os, pairs, assigned, wrong: wrong.slice(0, 5) };
}

const found = signal("");
void check().then((said) => found.set(JSON.stringify(said)));
mount(() => (
  <View>
    <Text testID="found" accessibilityLabel={found()}>found</Text>
  </View>
));
