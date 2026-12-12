import { Themes } from "ely/ui";
import { locale, mount, setAccessibilityFocus, signal, Text, View, type ViewRef } from "nsh";
import { setLocale } from "nsh/i18n";
import { FloatPanel } from "../panel/FloatPanel";
import type { Machine } from "../protocol/Machine";
import { ThreadHeader } from "../session/ThreadHeader";
import { IconButton } from "../ui/kit";
import { space, type } from "../ui/tokens";
import { PrefsStore, type PrefsStorage, type PrefsThemes } from "./prefs";
import { Settings } from "./Settings";

const MACHINES: Machine[] = [
  { id: "local", name: "RaidenMei", online: true },
  { id: "mac", name: "MacBook", online: true },
];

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
  const open = signal(true);
  const closedCount = signal(0);
  const hiddenFocused = signal(0);
  const flowArea = signal({ width: 0, height: 0 });
  let triggerRef: ViewRef | undefined;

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

  const prefs = signal(makePrefs(true));

  const closeSettings = () => {
    closedCount.set(closedCount() + 1);
    open.set(false);
    if (triggerRef) {
      triggerRef.focus();
      setAccessibilityFocus(triggerRef);
    }
  };

  return (
    <View testID="fixture" class="flex-1 bg-background">
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), padding: space(2) }}>
        <IconButton
          ref={(r) => (triggerRef = r)}
          testID="fixture-open-settings"
          glyph="settings"
          size="small"
          variant={open() ? "primary" : "quiet"}
          label="Open settings"
          onPress={() => open.set(!open())}
        />
        <View
          testID="toggle-omarchy"
          role="button"
          focusable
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
          focusable
          onPress={() => machines.set(machines().length > 1 ? [MACHINES[0]] : MACHINES)}
        >
          <Text style={{ fontSize: type.small.size }}>machines:{String(machines().length)}</Text>
        </View>
        <View testID="toggle-fail-save" role="button" focusable onPress={() => failSave.set(!failSave())}>
          <Text style={{ fontSize: type.small.size }}>failSave:{String(failSave())}</Text>
        </View>
        <Text testID="closed-count" accessibilityLabel={String(closedCount())} style={{ fontSize: type.small.size }}>
          closed:{closedCount()}
        </Text>
        <Text testID="last-theme" accessibilityLabel={prefs().theme()} style={{ fontSize: type.small.size }}>
          theme:{prefs().theme()}
        </Text>
        <Text testID="last-hook" accessibilityLabel={String(prefs().hooked())} style={{ fontSize: type.small.size }}>
          hook:{String(prefs().hooked())}
        </Text>
        <Text testID="hidden-focused" accessibilityLabel={String(hiddenFocused())} style={{ fontSize: type.small.size }}>
          hf:{hiddenFocused()}
        </Text>
      </View>

      {open() ? (
        <Settings
          prefs={prefs()}
          machines={machines}
          onClose={closeSettings}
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
        />
      ) : null}

      <View
        testID="hidden-session-pane"
        class="flex-1"
        accessibilityElementsHidden={open()}
        importantForAccessibility={open() ? "no-hide-descendants" : "auto"}
        style={{ display: open() ? "none" : "flex", minHeight: 0 }}
      >
        <ThreadHeader
          transitionKey={() => "local:s1:main:1"}
          draft={() => false}
          shareKey={() => null}
          originFontSize={() => type.title.size}
          title={() => "Real Session Title"}
          folder={() => null}
          parentTitle={() => null}
          backShareKey={() => null}
          onBack={() => {}}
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
        <View class="flex-1" style={{ position: "relative" }} onLayout={(e) => flowArea.set(e.bounds.size)}>
          <FloatPanel area={flowArea} suspended={open} followup={() => <Text testID="panel-body">Followup body</Text>} />
        </View>
      </View>
    </View>
  );
}

mount(() => <Fixture />);
