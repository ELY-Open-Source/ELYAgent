import { host, mount, signal, Text, View } from "nsh";
import { Composer } from "../composer/Composer";
import { createComposerState } from "../composer/state";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, dockMax, dockOver, dockWidth } from "../panel/model";
import { IconKey } from "../settings/controls";
import { createSettingsNav } from "../settings/SettingsNav";
import { PrefsStore } from "../settings/prefs";
import { DesktopLayout } from "./DesktopLayout";
import { createFold } from "./fold";

type Shown = { sidebar: number; dock: number; queue: number; error: number; chips: number; long: boolean };

/** The desktop window around the real composer of a running session; host `show` sets the sidebar's and the dock's wanted widths and what the composer holds. */
function Fixture() {
  const prefs = new PrefsStore();
  const settings = createSettingsNav();
  const row = signal(0);
  const open = signal(false);
  const shown = signal<Shown>({ sidebar: 280, dock: DOCK.initial, queue: 0, error: 0, chips: 0, long: false });
  const state = createComposerState();
  host.on<Shown>("show", (next) => {
    shown.set(next);
    open.set(false);
    void prefs.setSidebar(next.sidebar);
    state.setQueueEditing("m:s", null);
    state.setChips("m:s", Array.from({ length: next.chips }, (_, i) => ({ id: `c${i}`, name: `a${i}.png`, attach: { kind: "image" as const, mime: "image/png", data: "iVBORw0KGgo=", name: `a${i}.png` } })));
  });
  const long = () => shown().long;
  const fold = createFold(prefs, open);
  return (
    <DesktopLayout
      prefs={prefs}
      settings={settings}
      fold={fold}
      onRow={(w) => row.set(w)}
      panelOver={() => dockOver(row())}
      onHide={() => {}}
      sessionTree={() => <View testID="tree" accessibilityLabel={String(prefs.sidebar())} class="flex-1" />}
      settingsSidebar={() => <View />}
      settingsPane={() => <View />}
      header={() => (
        <View testID="header" style={{ height: 56, flexDirection: "row", alignItems: "center" }}>
          <Text style={{ flex: 1 }}>Title</Text>
          <IconKey testID="panel-toggle" glyph="panelRight" label="Panel" onPress={() => open.set(!open())} />
        </View>
      )}
      flow={() => <View testID="flow" class="flex-1" />}
      panel={() =>
        open() ? (
          <DockPanel mode={() => "files"} onMode={() => {}} width={() => dockWidth(shown().dock, row())} max={() => dockMax(row())} onWidth={() => {}} body={() => <View />} onClose={() => open.set(false)} />
        ) : null
      }
      composer={(height) => (
        <Composer
          sessionKey={() => "m:s"}
          height={height}
          state={state}
          locked={() => true}
          status={() => "running"}
          goal={() => false}
          swarm={long}
          agent={() => "claude"}
          model={() => (long() ? "claude-opus-5-5-long" : null)}
          workflow={() => (long() ? "careful-review" : null)}
          level={() => (long() ? "high" : null)}
          agents={() => []}
          workflows={() => []}
          online={() => true}
          onSend={() => Promise.resolve()}
          onStop={() => Promise.resolve()}
          onGoal={() => {}}
          queue={() => Array.from({ length: shown().queue }, (_, i) => ({ id: `q${i}`, text: `queued message ${i}` }))}
          onQueue={() => Promise.resolve()}
          error={() => (shown().error ? Array.from({ length: shown().error }, (_, i) => `reason ${i}`).join("\n") : null)}
          files={(q) => Promise.resolve({ entries: Array.from({ length: 30 }, (_, i) => ({ path: `src/m${i}.rs`, dir: false, changed: false })).filter((e) => e.path.includes(q)), truncated: false })}
        />
      )}
      dialog={() => <View />}
    />
  );
}

mount(() => <Fixture />);
