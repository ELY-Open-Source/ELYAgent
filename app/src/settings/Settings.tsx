import {
  cleanup,
  computed,
  createAnimatedValue,
  reduceMotion,
  setAccessibilityFocus,
  signal,
  Text,
  View,
  type JSX,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import type { Machine } from "../protocol/Machine";
import { escapeLayer } from "../ui/escape";
import { Button, IconButton, List, Select, Switch } from "../ui/kit";
import { crossFade, duration, glide, land } from "../ui/motion";
import { space, type } from "../ui/tokens";
import { OMARCHY_THEME, themeLabel, type AppLanguage, type PrefsStore } from "./prefs";

export const SETTINGS_TABS = ["connection", "agents", "workflows", "appearance", "language"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

const TAB_LABEL_KEY = {
  connection: "settings.tab.connection",
  agents: "settings.tab.agents",
  workflows: "settings.tab.workflows",
  appearance: "settings.tab.appearance",
  language: "settings.tab.language",
} as const;

type Box = { x: number; width: number };
/** Base width divisible by common DPI fractions (1.25x, 1.5x, 1.75x, 2x) so physical pixel snapping never skews scaleX. */
const PILL_BASE = 100;

export type SettingsProps = {
  prefs: PrefsStore;
  machines: () => readonly Machine[];
  initialTab?: SettingsTab;
  onClose: () => void;
  /** Slots filled by T38/T39, T34, and T35. */
  connection?: () => JSX.Element | null;
  agents?: (machineId: () => string | null) => JSX.Element | null;
  workflows?: (machineId: () => string | null) => JSX.Element | null;
};

/** Not from a text field: the workflow editor keeps an unsaved draft that leaving does not ask about. */
function EscapeKey(props: { onClose: () => void }) {
  escapeLayer({ close: props.onClose, text: false });
  return null;
}

/** 5-page Settings framework (Connection, Agents, Workflows, Appearance, Language) with a liquid stretch-and-settle tab capsule. */
export function Settings(props: SettingsProps) {
  const initial = props.initialTab ?? "appearance";
  const activeTab = signal<SettingsTab>(initial);
  const selectedMachine = signal<string | null>(null);
  const pillReady = signal(false);

  const boxes = new Map<SettingsTab, Box>();
  const pillLeft = createAnimatedValue(0);
  const pillScale = createAnimatedValue(0);
  const bodyShown = createAnimatedValue(1);
  let targetTab: SettingsTab = initial;
  let tabMoves = 0;
  let pillPhase: "idle" | "stretching" | "landing" = "idle";
  let focused = false;

  const snapPill = (tab: SettingsTab) => {
    const box = boxes.get(tab);
    if (!box || box.width <= 0) return;
    pillLeft.set(box.x);
    pillScale.set(box.width / PILL_BASE);
    pillReady.set(true);
  };

  const landPill = (tab: SettingsTab, id: number) => {
    const latest = boxes.get(tab);
    if (!latest || latest.width <= 0) {
      if (id === tabMoves) pillPhase = "idle";
      return;
    }
    pillPhase = "landing";
    pillReady.set(true);
    void Promise.all([land(pillLeft, latest.x), land(pillScale, latest.width / PILL_BASE)]).then(() => {
      if (id === tabMoves) pillPhase = "idle";
    });
  };

  const selectTab = (next: SettingsTab) => {
    if (next === targetTab) return;
    const prev = targetTab;
    targetTab = next;
    const id = ++tabMoves;

    if (reduceMotion()) {
      pillPhase = "idle";
      void crossFade(bodyShown, () => id === tabMoves, () => {
        activeTab.set(next);
        snapPill(next);
      });
      return;
    }

    activeTab.set(next);
    bodyShown.set(1);
    const from = boxes.get(prev);
    const to = boxes.get(next);
    if (!from || !to || to.width <= 0) {
      pillPhase = "idle";
      snapPill(next);
      return;
    }

    const spanLeft = Math.min(from.x, to.x);
    const spanRight = Math.max(from.x + from.width, to.x + to.width);
    const spanWidth = spanRight - spanLeft;
    const stretchMs = Math.round(duration("indicator") * 0.35);

    pillPhase = "stretching";
    // Liquid Tab Bar: stretch capsule across the path on A7 curve first, then settle onto destination tab on spring.
    void Promise.all([
      glide(pillLeft, spanLeft, stretchMs),
      glide(pillScale, spanWidth / PILL_BASE, stretchMs),
    ]).then(() => {
      if (id !== tabMoves) return;
      landPill(next, id);
    });
  };

  // Resolve target machine for per-machine Agents and Workflows tabs.
  const targetMachineId = computed<string | null>(() => {
    const list = props.machines();
    const chosen = selectedMachine();
    if (chosen && list.some((m) => m.id === chosen)) return chosen;
    return list.find((m) => m.online)?.id ?? list[0]?.id ?? null;
  });

  cleanup(() => {
    ++tabMoves;
  });

  const needsMachine = computed(() => activeTab() === "agents" || activeTab() === "workflows");
  const lang = () => props.prefs.language();

  const focusHeading = (ref: ViewRef) => {
    if (focused) return;
    focused = true;
    ref.focus();
    setAccessibilityFocus(ref);
  };

  return (
    <View testID="settings-screen" class="flex-1 bg-background" style={{ padding: space(6), gap: space(6), minHeight: 0 }}>
      <EscapeKey onClose={props.onClose} />
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(4) }}>
        <View
          ref={focusHeading}
          testID="settings-title"
          focusable
          role="header"
          accessibilityLabel={t("settings.title")}
          class="focus-visible:text-ring"
        >
          <Text class="text-foreground" style={{ fontSize: type.title.size, fontWeight: type.title.weight }}>
            {t("settings.title")}
          </Text>
        </View>
        <IconButton
          testID="settings-close"
          glyph="close"
          label={t("settings.close")}
          variant="quiet"
          size="small"
          onPress={props.onClose}
        />
      </View>

      <View testID="settings-tabs" role="tablist" style={{ position: "relative", flexDirection: "row", gap: space(4) }}>
        <View
          testID="settings-tab-pill"
          class="bg-primary"
          style={{
            position: "absolute",
            left: 0,
            bottom: 0,
            width: PILL_BASE,
            height: 2,
            opacity: pillReady() ? 1 : 0,
            translate: [pillLeft, 0],
            scale: [pillScale, 1],
            transformOrigin: "0px 50%",
          }}
        />
        {SETTINGS_TABS.map((tab) => {
          const selected = () => activeTab() === tab;
          return (
            <View
              testID={`settings-tab-${tab}`}
              role="tab"
              focusable
              accessibilityLabel={t(TAB_LABEL_KEY[tab])}
              accessibilityState={{ selected: selected() }}
              onLayout={(e) => {
                const next = { x: e.bounds.origin.x, width: e.bounds.size.width };
                const prev = boxes.get(tab);
                if (!prev || prev.x !== next.x || prev.width !== next.width) {
                  boxes.set(tab, next);
                  if (tab === targetTab) {
                    if (pillPhase === "idle") {
                      snapPill(tab);
                    } else if (pillPhase === "landing") {
                      landPill(tab, tabMoves);
                    }
                  }
                }
              }}
              onPress={() => selectTab(tab)}
              style={{ paddingBottom: space(2) }}
            >
              <Text
                class={selected() ? "text-foreground" : "text-muted-foreground"}
                style={{
                  fontSize: type.body.size,
                  fontWeight: selected() ? type.bodyStrong.weight : type.body.weight,
                }}
              >
                {t(TAB_LABEL_KEY[tab])}
              </Text>
            </View>
          );
        })}
      </View>

      {needsMachine() && props.machines().length > 1 ? (
        <View testID="settings-machine" style={{ width: space(60) }}>
          <Select
            testID="settings-machine-select"
            label={t("new.machine")}
            items={props.machines().map((m) => ({ value: m.id, title: m.name }))}
            value={targetMachineId()}
            onChange={(e) => {
              if (e.value) selectedMachine.set(e.value);
            }}
          />
        </View>
      ) : null}

      <List class="flex-1" style={{ minHeight: 0 }} each={["body"]} keyExtractor={(k) => k}>
        {() => (
          <View testID={`settings-page-${activeTab()}`} style={{ opacity: bodyShown, gap: space(6), paddingBottom: space(6) }}>
            {activeTab() === "connection" ? (props.connection ? props.connection() : null) : null}
            {activeTab() === "agents" ? (props.agents ? props.agents(targetMachineId) : null) : null}
            {activeTab() === "workflows" ? (props.workflows ? props.workflows(targetMachineId) : null) : null}

            {activeTab() === "appearance" ? (
              <View testID="settings-appearance" style={{ gap: space(6) }}>
                <View testID="settings-themes" style={{ flexDirection: "row", flexWrap: "wrap", gap: space(3) }}>
                  {props.prefs.omarchy ? (
                    <Button
                      testID="theme-omarchy"
                      label={t("settings.appearance.omarchy")}
                      variant={props.prefs.theme() === OMARCHY_THEME ? "primary" : "outline"}
                      onPress={() => void props.prefs.setTheme(OMARCHY_THEME)}
                    />
                  ) : null}
                  {props.prefs.themes.map((item) => (
                    <Button
                      testID={`theme-${item.id}`}
                      label={themeLabel(item, lang())}
                      variant={props.prefs.theme() === item.id ? "primary" : "outline"}
                      onPress={() => void props.prefs.setTheme(item.id)}
                    />
                  ))}
                </View>

                {props.prefs.omarchy ? (
                  <View style={{ alignSelf: "flex-start" }}>
                    <Switch
                      testID="settings-omarchy-hook"
                      label={t("settings.appearance.hook")}
                      checked={props.prefs.hooked()}
                      onChange={(e) => void props.prefs.setHook(e.value)}
                    />
                  </View>
                ) : null}

                {props.prefs.themeError() !== null ? (
                  <Text
                    testID="settings-theme-error"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, fontWeight: type.smallStrong.weight }}
                  >
                    {t("settings.appearance.failed")}
                  </Text>
                ) : null}

                {props.prefs.storageError() !== null ? (
                  <Text
                    testID="settings-storage-error"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, fontWeight: type.smallStrong.weight }}
                  >
                    {t(props.prefs.storageError()!)}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {activeTab() === "language" ? (
              <View testID="settings-language" style={{ gap: space(6) }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(3) }}>
                  {(["zh-CN", "en"] as const).map((code: AppLanguage) => (
                    <Button
                      testID={`lang-${code}`}
                      label={t(code === "zh-CN" ? "settings.language.zh" : "settings.language.en")}
                      variant={lang() === code ? "primary" : "outline"}
                      onPress={() => void props.prefs.setLanguage(code)}
                    />
                  ))}
                </View>

                {props.prefs.storageError() !== null ? (
                  <Text
                    testID="settings-storage-error"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, fontWeight: type.smallStrong.weight }}
                  >
                    {t(props.prefs.storageError()!)}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        )}
      </List>
    </View>
  );
}
