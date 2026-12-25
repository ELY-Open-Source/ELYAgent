import { host, mount, signal, Text, View } from "nsh";
import type { Session } from "../protocol/Session";
import type { ThreadSelection } from "../tree/model";
import { bindCommands, CommandPalette, type Commands } from "./Palette";
import { createRecent } from "./recent";
import { COMMANDS, createShortcuts, type CommandId } from "./shortcuts";

/** The palette over the sessions host `sessions` gives, all of them on machine `m`. */
function Fixture() {
  const open = signal(false);
  const ran = signal<string[]>([]);
  const selected = signal<ThreadSelection | null>(null);
  const sessions = signal<Session[]>([]);
  const shortcuts = createShortcuts();
  const recent = createRecent({ machines: () => [{ machine: { id: "m", name: "m", online: true }, sessions: sessions() }], selected, isRun: () => false, open: (to) => selected.set(to) });
  const commands = Object.fromEntries(COMMANDS.map((id: CommandId) => [id, { label: () => `Run ${id}`, can: () => true, run: () => (id === "palette" ? open.set(!open()) : ran.set([...ran(), id])) }])) as unknown as Commands;
  bindCommands(commands, shortcuts, (n) => ran.set([...ran(), `jump ${n}`]));
  host.on<Session[]>("sessions", (list) => sessions.set(list));
  return (
    <View style={{ flex: 1 }}>
      <Text testID="ran" accessibilityLabel={ran().join(",")}>ran</Text>
      <Text testID="open" accessibilityLabel={selected()?.session ?? "none"}>open</Text>
      <CommandPalette open={open} commands={commands} shortcuts={shortcuts} sessions={{ recent: recent.others, find: recent.find, open: (machine, session) => selected.set({ machine, session, thread: "main" }) }} onClose={() => open.set(false)} />
    </View>
  );
}

mount(() => <Fixture />);
