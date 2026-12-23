import { host, mount, signal, Text, View } from "nsh";
import { escapeLayer } from "../ui/escape";
import { bindCommands, CommandPalette, type Commands } from "./Palette";
import { COMMANDS, createShortcuts, type CommandId } from "./shortcuts";

type State = { can: boolean; label: string };

/** A dialog over the app, as the delete and rewind ones register themselves. */
function Dialog() {
  escapeLayer({ close: () => {}, text: true, modal: true });
  return <Text testID="dialog">dialog</Text>;
}

/** The palette and the bound shortcuts over commands whose state host `push` sets, logging what ran. */
function Fixture() {
  const open = signal(false);
  const dialog = signal(false);
  const ran = signal<string[]>([]);
  const states = signal<Readonly<Record<string, State>>>(Object.fromEntries(COMMANDS.map((id) => [id, { can: true, label: `Run ${id}` }])));
  const shortcuts = createShortcuts();
  const commands = Object.fromEntries(
    COMMANDS.map((id: CommandId) => [id, { label: () => states()[id].label, can: () => states()[id].can, run: () => (id === "palette" ? open.set(!open()) : ran.set([...ran(), id])) }]),
  ) as unknown as Commands;
  bindCommands(commands, shortcuts);
  host.on<Record<string, State>>("push", (next) => states.set({ ...states(), ...next }));
  host.on<boolean>("dialog", (on) => dialog.set(on));
  return (
    <View style={{ flex: 1 }}>
      <Text testID="ran" accessibilityLabel={ran().join(",")}>ran</Text>
      <Text testID="broken" accessibilityLabel={Object.keys(shortcuts.broken()).join(",")}>broken</Text>
      {dialog() ? <Dialog /> : null}
      <CommandPalette open={open} commands={commands} shortcuts={shortcuts} onClose={() => open.set(false)} />
    </View>
  );
}

mount(() => <Fixture />);
