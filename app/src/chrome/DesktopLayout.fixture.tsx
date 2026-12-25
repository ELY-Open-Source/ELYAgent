import { host, mount, signal, Text, View } from "nsh";
import { Composer } from "../composer/Composer";
import { createComposerState } from "../composer/state";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, dockMax, dockOver, dockWidth, type PanelMode } from "../panel/model";
import { createSettingsNav, type SettingsTab } from "../settings/SettingsNav";
import { PrefsStore } from "../settings/prefs";
import { IconKey } from "../settings/controls";
import { space } from "../ui/tokens";
import { DesktopLayout } from "./DesktopLayout";
import { createFold } from "./fold";

function Fixture() {
  const prefs = new PrefsStore();
  const settings = createSettingsNav();
  const open = signal(false);
  const mode = signal<PanelMode>("changes");
  const row = signal(0);
  const page = (tab: SettingsTab) => (settings.wanted() ? settings.select(tab) : settings.show(tab));
  host.on<SettingsTab[]>("pages", (tabs) => tabs.forEach(page));
  const real = signal(false);
  host.on("real-composer", () => real.set(true));
  const wrap = signal(false);
  host.on("two-line-error", () => wrap.set(true));
  const full = signal(false);
  host.on("full-row", () => full.set(true));
  const state = createComposerState();
  host.on("chips", () => state.setChips("m:s", ["a.png", "b.png"].map((name) => ({ id: name, name, attach: { kind: "image", mime: "image/png", data: "iVBORw0KGgo=", name } }))));
  const queue = Array.from({ length: 10 }, (_, i) => ({ id: `q${i}`, text: `queued message ${i}` }));
  const fold = createFold(prefs, open);
  /** Every width the thread's row was laid out at. */
  const widths: number[] = [];
  const laid = signal("");
  host.on("widths", () => laid.set(widths.splice(0).join()));
  host.on("restore", () => void prefs.restore());
  host.on("settings-close", () => settings.close());
  return (
    <DesktopLayout
      prefs={prefs}
      settings={settings}
      fold={fold}
      onRow={(w) => (widths.push(w), row.set(w))}
      panelOver={() => dockOver(row())}
      onHide={() => {}}
      sessionTree={() => <View testID="tree" class="flex-1" />}
      settingsSidebar={() => <View />}
      settingsPane={() => <Text testID="settings-tab">{`tab:${settings.tab()}`}</Text>}
      header={() => (
        <View testID="header" style={{ flexDirection: "row", alignItems: "center", padding: space(3) }}>
          <Text style={{ flex: 1 }}>Title</Text>
          <IconKey testID="panel-toggle" glyph="panelRight" label="Panel" onPress={() => open.set(!open())} />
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
      composer={(height) =>
        real() ? (
          <Composer
            sessionKey={() => "m:s"}
            height={height}
            state={state}
            locked={() => true}
            status={() => "running"}
            goal={() => false}
            swarm={full}
            agent={() => "claude"}
            model={() => (full() ? "claude-opus-5-5-long" : null)}
            workflow={() => (full() ? "careful-review" : null)}
            agents={() => []}
            level={() => (full() ? "high" : null)}
            workflows={() => []}
            online={() => true}
            onSend={() => Promise.resolve()}
            onStop={() => Promise.resolve()}
            onGoal={() => {}}
            queue={() => queue}
            onQueue={() => Promise.resolve()}
            error={() => (wrap() ? "Could not send: the session is busy\nCore said: dir_busy" : "Could not send: the session is busy")}
            files={(q) => Promise.resolve({ entries: Array.from({ length: 30 }, (_, i) => ({ path: `src/m${i}.rs`, dir: false, changed: false })).filter((e) => e.path.includes(q)), truncated: false })}
          />
        ) : (
          <View testID="composer" style={{ height: 80 }} />
        )
      }
      dialog={() => <Text testID="widths" accessibilityLabel={laid() || "none"} style={{ position: "absolute" }}>{" "}</Text>}
    />
  );
}

mount(() => <Fixture />);
