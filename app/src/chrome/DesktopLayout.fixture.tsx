import { mount, signal, Text, View } from "nsh";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, dockMax, dockOver, dockWidth, type PanelMode } from "../panel/model";
import { createSettingsNav } from "../settings/Settings";
import { PrefsStore } from "../settings/prefs";
import { IconKey } from "../settings/controls";
import { space } from "../ui/tokens";
import { DesktopLayout } from "./DesktopLayout";

function Fixture() {
  const prefs = new PrefsStore();
  const settings = createSettingsNav();
  const open = signal(false);
  const mode = signal<PanelMode>("changes");
  const row = signal(0);
  return (
    <DesktopLayout
      prefs={prefs}
      settings={settings}
      onRow={(w) => row.set(w)}
      panelOver={() => dockOver(row())}
      onHide={() => {}}
      sessionTree={() => <View testID="tree" class="flex-1" />}
      settingsSidebar={() => <View />}
      settingsPane={() => <View />}
      header={() => (
        <View testID="header" style={{ flexDirection: "row", alignItems: "center", padding: space(3) }}>
          <Text style={{ flex: 1 }}>Title</Text>
          <IconKey testID="panel-toggle" glyph="menu" label="Panel" onPress={() => open.set(!open())} />
        </View>
      )}
      flow={() => <View testID="flow" class="flex-1" />}
      panel={() =>
        open() ? (
          <DockPanel
            mode={mode}
            onMode={(m) => mode.set(m)}
            width={() => dockWidth(DOCK.initial, row())}
            max={() => dockMax(row())}
            onWidth={() => {}}
            body={(m) => <Text testID={`body-${m}`}>{m}</Text>}
            onClose={() => open.set(false)}
          />
        ) : null
      }
      composer={() => <View testID="composer" style={{ height: 80 }} />}
      dialog={() => <View />}
    />
  );
}

mount(() => <Fixture />);
