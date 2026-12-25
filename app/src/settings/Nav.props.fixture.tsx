import { host, mount, reduceMotion, signal, Text, View } from "nsh";
import { DesktopLayout } from "../chrome/DesktopLayout";
import { createFold } from "../chrome/fold";
import { PrefsStore } from "./prefs";
import { SettingsPane } from "./Settings";
import { createSettingsNav, SettingsSidebar, type SettingsTab } from "./SettingsNav";

const MACHINES = ["m1", "m2", "m3"].map((id) => ({ id, name: id, online: true }));
let mounts = 0;

/** A main column with state of its own: how often it was mounted and how often it was pressed. */
function Main() {
  const mounted = ++mounts;
  const presses = signal(0);
  return (
    <View testID="main-state" role="button" accessibilityLabel={`mount ${mounted}, presses ${presses()}`} onPress={() => presses.set(presses() + 1)} class="flex-1">
      <Text>main</Text>
    </View>
  );
}

/** The desktop window with real settings over a main column, and what those settings want shown (`nav-state`); host `page` asks for a page, with a machine if named, as the app's own openers do. */
function Fixture() {
  const prefs = new PrefsStore();
  const machine = signal<string | null>(null);
  const settings = createSettingsNav({ onEscape: () => close() });
  const close = () => {
    machine.set(null);
    settings.close();
  };
  host.on("close", close);
  host.on<{ tab: SettingsTab; machine: string | null }>("page", (p) => {
    if (p.machine) machine.set(p.machine);
    if (settings.wanted()) settings.select(p.tab);
    else settings.show(p.tab);
  });
  const slot = (tab: string) => (id: () => string | null) => <Text testID={`slot-${tab}`} accessibilityLabel={id() ?? "none"}>{tab}</Text>;
  const state = () => JSON.stringify({ wanted: settings.wanted(), tab: settings.tab(), still: reduceMotion() });
  const fold = createFold(prefs, () => false);
  return (
    <View class="flex-1">
      <Text testID="nav-state" accessibilityLabel={state()}>state</Text>
      <DesktopLayout
        prefs={prefs}
        settings={settings}
        fold={fold}
        onRow={() => {}}
        panelOver={() => false}
        onHide={() => {}}
        sessionTree={() => <View testID="tree" class="flex-1" />}
        settingsSidebar={() => <SettingsSidebar active={settings.wanted} tab={settings.tab} onSelect={settings.select} onClose={close} chromeOpacity={settings.navOpacity} />}
        settingsPane={() => (
          <SettingsPane
            prefs={prefs}
            machines={() => MACHINES}
            tab={settings.tab}
            machine={machine}
            paneOpacity={settings.navOpacity}
            connection={() => <Text testID="slot-connection">connection</Text>}
            agents={slot("agents")}
            workflows={slot("workflows")}
            mcp={slot("mcp")}
            skills={slot("skills")}
          />
        )}
        header={() => <View testID="header" style={{ height: 40 }} />}
        flow={() => <Main />}
        panel={() => null}
        composer={() => <View testID="composer" style={{ height: 80 }} />}
        dialog={() => <View />}
      />
    </View>
  );
}

mount(() => <Fixture />);
