import { host, mount, signal, Text, View } from "nsh";
import { createSettingsDoor } from "./settingsDoor";

/** The app's settings door alone, with nothing to take its machine request; host `agents` presses Manage agents with the new session on that machine. */
function Fixture() {
  const machine = signal<string | null>(null);
  const door = createSettingsDoor({ desktop: true, machine });
  host.on<string>("agents", (id) => {
    machine.set(id);
    door.openAgentsSettings();
  });
  return (
    <View>
      <Text>{`asked:${door.settingsMachine() ?? "none"} open:${door.settings.wanted()}`}</Text>
    </View>
  );
}

mount(() => <Fixture />);
