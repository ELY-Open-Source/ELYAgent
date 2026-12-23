import { host, mount, signal, Text, View } from "nsh";
import { bindCommands, CommandPalette, type Commands } from "./Palette";
import { COMMANDS, createShortcuts, type CommandId } from "./shortcuts";

function Fixture() {
  const open = signal(false);
  const ran = signal<string[]>([]);
  const running = signal(false);
  let asked = 0;
  const shownAsked = signal(0);
  host.on("asked", () => shownAsked.set(asked));
  const saved = new Map<string, string>([["settings.shortcuts", JSON.stringify({ rename: "mod+q" })]]);
  const shortcuts = createShortcuts({ getItem: async (k) => saved.get(k) ?? null, setItem: async (k, v) => void saved.set(k, v) });
  const commands = Object.fromEntries(
    COMMANDS.map((id: CommandId) => [
      id,
      {
        label: () => (id === "palette" ? "Command palette" : id === "pin" && running() ? "Run unpin" : `Run ${id}`),
        can: () => (asked++, id === "stop" ? running() : id === "continue" ? !running() : true),
        run: () => (id === "palette" ? open.set(!open()) : ran.set([...ran(), id])),
      },
    ]),
  ) as unknown as Commands;
  bindCommands(commands, shortcuts);
  host.on("push-running", () => running.set(!running()));
  return (
    <View style={{ flex: 1 }}>
      <Text testID="ran">{`ran:${ran().join(",")}`}</Text>
      <Text testID="asked">{`asked:${shownAsked()}`}</Text>
      <Text testID="broken">{`broken:${Object.keys(shortcuts.broken()).join(",")}`}</Text>
      <View testID="toggle-running" role="button" accessibilityLabel="running" onPress={() => running.set(!running())} style={{ width: 40, height: 20 }} />
      <CommandPalette open={open} commands={commands} shortcuts={shortcuts} onClose={() => open.set(false)} />
    </View>
  );
}

mount(() => <Fixture />);
