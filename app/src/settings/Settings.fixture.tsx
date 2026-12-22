import { Themes } from "ely/ui";
import { host, locale, mount, setAccessibilityFocus, signal, Text, token, View, type ViewRef } from "nsh";
import { setLocale } from "nsh/i18n";
import { createShortcuts } from "../commands/shortcuts";
import { createNotify } from "../net/notify";
import { createUpdates } from "../net/update";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, type PanelMode } from "../panel/model";
import type { Machine } from "../protocol/Machine";
import { ThreadHeader } from "../session/ThreadHeader";
import { SessionTree } from "../tree/SessionTree";
import type { MachineSessions } from "../tree/model";
import { space, type } from "../ui/tokens";
import { hairline, IconKey } from "./controls";
import { keepAppFonts, PrefsStore, type PrefsStorage, type PrefsThemes } from "./prefs";
import { SettingsPane } from "./Settings";
import { createSettingsNav, SettingsSidebar } from "./SettingsNav";

const MACHINES: Machine[] = [
  { id: "local", name: "RaidenMei", online: true },
  { id: "mac", name: "MacBook", online: true },
];

const NOW = Date.now();

function Fixture() {
  const saved = new Map<string, string>();
  const failSave = signal(false);
  const storage: PrefsStorage = {
    getItem: async (k) => saved.get(k) ?? null,
    setItem: async (k, v) => {
      if (failSave()) throw new Error("disk full");
      saved.set(k, v);
    },
  };

  const omarchyMode = signal(true);
  const machines = signal<Machine[]>(MACHINES);
  const asked = signal<string | null>(null);
  host.on<string>("ask-machine", (id) => asked.set(id));
  const selectedSession = signal("s1");
  let sidebarMountCount = 0;
  const sidebarMounts = signal(0);
  const closedCount = signal(0);
  const hiddenFocused = signal(0);
  const dock = signal(false);
  const dockMode = signal<PanelMode>("followup");
  let settingsBtnRef: ViewRef | undefined;
  const settings = createSettingsNav({ open: true, onEscape: () => closeSettings() });

  const makePrefs = (omarchy: boolean) => {
    const api: PrefsThemes = {
      list: () => Themes.list(),
      set: async (id) => {
        await Themes.set(id);
      },
      follow: (on) => {
        if (!omarchy) return false;
        void on;
        return true;
      },
      hook: (on) => {
        if (!omarchy) return false;
        void on;
        return true;
      },
    };
    const store = new PrefsStore({
      storage,
      themes: api,
      currentLocale: locale,
      setLocale: (tag) => setLocale(tag),
    });
    void store.restore();
    return store;
  };

  keepAppFonts();
  const prefs = signal(makePrefs(true));
  const shortcuts = createShortcuts();
  const notified = new Map<string, string>();
  const notify = createNotify(
    { permission: async () => "default", requestPermission: async () => "denied", show: async () => true, on: () => () => {} },
    { getItem: async (k) => notified.get(k) ?? null, setItem: async (k, v) => void notified.set(k, v) },
  );

  const update = createUpdates(
    { kind: "core", online: () => true, call: async () => ({ current: "0.1.0", latest: "0.2.0", url: "https://example.com/v0.2.0", newer: true }) },
    () => false,
    async () => ({ opened: true }),
  );

  const closeSettings = () => {
    closedCount.set(closedCount() + 1);
    settings.close(() => {
      if (settingsBtnRef) {
        settingsBtnRef.focus();
        setAccessibilityFocus(settingsBtnRef);
      }
    });
  };

  const treeMachines = (): MachineSessions[] =>
    machines().map((machine, idx) => ({
      machine,
      sessions:
        idx === 0
          ? [
              { id: "s1", dir: "/work/ely", agent: "claude", title: "Real Session Title", status: "waiting", goal: false, created: NOW - 60_000, active: NOW - 60_000, rev: 1 },
              { id: "s2", dir: "/work/ely", agent: "claude", title: "Second Session", status: "waiting", goal: false, created: NOW - 120_000, active: NOW - 120_000, rev: 1 },
            ]
          : [],
    }));

  return (
    <View testID="fixture" class="flex-1 flex-row bg-background">
      <View
        testID="sidebar"
        style={{
          width: 280,
          paddingHorizontal: space(2),
          paddingVertical: space(4),
          borderRightWidth: 1,
          borderRightColor: hairline(),
        }}
      >
        <View class="flex-1" style={{ position: "relative", minHeight: 0 }}>
          <View
            accessibilityElementsHidden={settings.open()}
            importantForAccessibility={settings.open() ? "no-hide-descendants" : "auto"}
            style={
              settings.treeParked()
                ? { display: "none" }
                : settings.open()
                  ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
                  : { flex: 1, minHeight: 0, zIndex: 1 }
            }
          >
            <SessionTree
              machines={treeMachines}
              selected={() => ({ machine: "local", session: selectedSession(), thread: "main" })}
              onSelect={(sel) => selectedSession.set(sel.session)}
              onNew={() => {}}
              onSettings={() => (settings.wanted() ? closeSettings() : settings.show())}
              settingsOpen={settings.wanted}
              settingsRef={(r) => (settingsBtnRef = r)}
              settingsCovers
              deferFocus={settings.deferFocus}
              chromeOpacity={settings.treeOpacity}
            />
          </View>
          {settings.navMounted() ? (
            <View
              accessibilityElementsHidden={!settings.wanted()}
              importantForAccessibility={!settings.wanted() ? "no-hide-descendants" : "auto"}
              style={
                settings.open()
                  ? { flex: 1, minHeight: 0, zIndex: 2, ...(settings.wanted() ? null : { pointerEvents: "none" }) }
                  : { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
              }
            >
              {(() => {
                sidebarMounts.set(++sidebarMountCount);
                return null;
              })()}
              <SettingsSidebar
                active={settings.wanted}
                tab={settings.tab}
                onSelect={settings.select}
                onClose={closeSettings}
                chromeOpacity={settings.navOpacity}
              />
            </View>
          ) : null}
        </View>
      </View>

      <View testID="thread" class="flex-1" style={{ minHeight: 0 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(2), paddingHorizontal: space(4), paddingTop: space(2) }}>
          <View
            testID="toggle-omarchy"
            role="button"
            onPress={() => {
              const next = !omarchyMode();
              omarchyMode.set(next);
              prefs.set(makePrefs(next));
            }}
          >
            <Text style={{ fontSize: type.small.size }}>omarchy:{String(omarchyMode())}</Text>
          </View>
          <View
            testID="toggle-single-machine"
            role="button"
            onPress={() => machines.set(machines().length > 1 ? [MACHINES[0]] : MACHINES)}
          >
            <Text style={{ fontSize: type.small.size }}>machines:{String(machines().length)}</Text>
            <Text style={{ fontSize: type.small.size }}>{`asked:${asked() ?? "none"}`}</Text>
          </View>
          <View testID="toggle-fail-save" role="button" onPress={() => failSave.set(!failSave())}>
            <Text style={{ fontSize: type.small.size }}>failSave:{String(failSave())}</Text>
          </View>
          <Text testID="closed-count" accessibilityLabel={String(closedCount())} style={{ fontSize: type.small.size }}>
            closed:{closedCount()}
          </Text>
          <Text testID="last-theme" accessibilityLabel={prefs().theme()} style={{ fontSize: type.small.size }}>
            theme:{prefs().theme()}
          </Text>
          <Text style={{ fontSize: type.small.size }}>{`fonts:${token("font-sans")}|${token("font-mono")}`}</Text>
          <Text testID="last-hook" accessibilityLabel={String(prefs().hooked())} style={{ fontSize: type.small.size }}>
            hook:{String(prefs().hooked())}
          </Text>
          <Text testID="last-backdrop" accessibilityLabel={prefs().backdrop()} style={{ fontSize: type.small.size }}>
            backdrop:{prefs().backdrop()}
          </Text>
          <Text testID="last-opacity" accessibilityLabel={String(prefs().opacity())} style={{ fontSize: type.small.size }}>
            opacity:{prefs().opacity()}
          </Text>
          <View testID="reopen-settings" role="button" onPress={() => settings.show()}>
            <Text style={{ fontSize: type.small.size }}>reopen</Text>
          </View>
          <Text testID="selected-session" accessibilityLabel={selectedSession()} style={{ fontSize: type.small.size }}>
            sel:{selectedSession()}
          </Text>
          <Text testID="sidebar-mounts" accessibilityLabel={String(sidebarMounts())} style={{ fontSize: type.small.size }}>
            sm:{sidebarMounts()}
          </Text>
          <Text testID="hidden-focused" accessibilityLabel={String(hiddenFocused())} style={{ fontSize: type.small.size }}>
            hf:{hiddenFocused()}
          </Text>
        </View>

        <View class="flex-1" style={{ position: "relative", minHeight: 0 }}>
          {settings.navMounted() ? (
            <View
              accessibilityElementsHidden={!settings.wanted()}
              importantForAccessibility={!settings.wanted() ? "no-hide-descendants" : "auto"}
              style={
                settings.open()
                  ? { flex: 1, minHeight: 0, zIndex: 2, ...(settings.wanted() ? null : { pointerEvents: "none" }) }
                  : { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
              }
            >
              <SettingsPane
                prefs={prefs()}
                machines={machines}
                tab={settings.tab}
                machine={asked}
                paneOpacity={settings.navOpacity}
                connection={() => <Text testID="slot-connection">connection-slot</Text>}
                agents={(machineId) => (
                  <Text testID="slot-agents" accessibilityLabel={machineId() ?? ""}>
                    agents:{machineId() ?? "none"}
                  </Text>
                )}
                workflows={(machineId) => (
                  <Text testID="slot-workflows" accessibilityLabel={machineId() ?? ""}>
                    workflows:{machineId() ?? "none"}
                  </Text>
                )}
                notify={notify}
                update={update}
                shortcuts={{ table: shortcuts, label: (id) => `cmd ${id}` }}
              />
            </View>
          ) : null}

          <View
            testID="hidden-session-pane"
            class="flex-1"
            accessibilityElementsHidden={settings.wanted()}
            importantForAccessibility={settings.wanted() ? "no-hide-descendants" : "auto"}
            style={
              settings.treeParked()
                ? { display: "none" }
                : settings.open()
                  ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none", opacity: settings.treeOpacity }
                  : { flex: 1, minHeight: 0, zIndex: 1, opacity: settings.treeOpacity, ...(settings.wanted() ? { pointerEvents: "none" } : null) }
            }
          >
            <ThreadHeader
              transitionKey={() => "local:s1:main:1"}
              draft={() => false}
              title={() => "Real Session Title"}
              folder={() => null}
              parentTitle={() => null}
              onBack={() => {}}
              trailing={() => <IconKey testID="panel-toggle" glyph="panelRight" label="Panel" onPress={() => dock.set(!dock())} />}
            />
            <View
              testID="hidden-probe"
              role="button"
              focusable
              accessibilityLabel="Hidden probe"
              onFocus={() => hiddenFocused.set(hiddenFocused() + 1)}
            >
              <Text>Hidden probe</Text>
            </View>
            <View class="flex-1 flex-row" style={{ minHeight: 0 }}>
              <View class="flex-1" />
              {dock() ? (
                <DockPanel
                  mode={dockMode}
                  onMode={(m) => dockMode.set(m)}
                  width={() => DOCK.initial}
                  max={() => DOCK.initial}
                  onWidth={() => {}}
                  body={() => <Text>Followup body</Text>}
                  onClose={() => dock.set(false)}
                />
              ) : null}
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

mount(() => <Fixture />);
