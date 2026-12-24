import { host, mount, reduceMotion, signal, Text, View } from "nsh";
import { createSettingsDoor } from "./settingsDoor";

/** The app's settings door alone, with nothing to take its machine request; host `agents` presses Manage agents with the new session on that machine, `fades` reads how far the sessions and Settings are shown. */
function Fixture() {
  const machine = signal<string | null>(null);
  const door = createSettingsDoor({ desktop: true, machine });
  host.on<string>("agents", (id) => {
    machine.set(id);
    door.openAgentsSettings();
  });
  const fades = signal("");
  host.on<number>("fades", (n) => void Promise.all([door.settings.treeOpacity.getValue(), door.settings.navOpacity.getValue()]).then((at) => fades.set(`fades:${n}:${at.join(":")}`)));
  return (
    <View>
      <Text>{fades()}</Text>
      <Text>{reduceMotion() ? "motion:reduced" : "motion:full"}</Text>
      <Text>{`asked:${door.settingsMachine() ?? "none"} open:${door.settings.wanted()}`}</Text>
    </View>
  );
}

mount(() => <Fixture />);
