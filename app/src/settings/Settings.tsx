import { AppThemes, type ThemeSwatch } from "ely/app";
import {
  cleanup,
  colorScheme,
  computed,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  token,
  untracked,
  View,
  type AnimatedValue,
  type JSX,
  type Signal,
} from "nsh";
import { t } from "nsh/i18n";
import { Picker } from "../composer/Picker";
import type { CommandId, Shortcuts } from "../commands/shortcuts";
import type { Notify } from "../net/notify";
import type { Updates } from "../net/update";
import type { Machine } from "../protocol/Machine";
import { Icon } from "../ui/kit";
import { crossFade, duration, NUDGE, nudge, press, slide, tactile } from "../ui/motion";
import { content, icon, radius, row as rows, space, type } from "../ui/tokens";
import { BackdropCard } from "./BackdropCard";
import { UpdateCard } from "./UpdateCard";
import { ShortcutsPage } from "./ShortcutsPage";
import { rowFocus, rowHover, SettingsGroup, SettingsRow, SettingsSeam, ToggleSwitch } from "./controls";
import { OMARCHY_THEME, themeLabel, type AppLanguage, type PrefsStore } from "./prefs";
import { box, HALF_FADE, lit, R, SETTINGS_TABS, TAB_LABEL_KEY, type SettingsTab } from "./SettingsNav";

const PAD = platform.desktop ? space(4) : space(6);
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const GRID_GAP = space(3);
const SWATCH_H = platform.desktop ? space(12) : space(14);
const CARD_LABEL_H = platform.desktop ? space(9) : space(10);

let cachedSwatches: ReadonlyMap<string, ThemeSwatch> | null = null;
function loadSwatches(): ReadonlyMap<string, ThemeSwatch> {
  if (cachedSwatches) return cachedSwatches;
  const map = new Map<string, ThemeSwatch>();
  for (const s of AppThemes.swatches()) map.set(s.id, s);
  cachedSwatches = map;
  return map;
}

function resolveSwatch(swatch: ThemeSwatch | undefined): { bg: string; card: string; fg: string; accent: string } {
  if (!swatch) {
    return { bg: token("background"), card: token("card"), fg: token("foreground"), accent: token("accent") };
  }
  return colorScheme() === "dark"
    ? { bg: swatch.darkBg, card: swatch.darkCard, fg: swatch.darkFg, accent: swatch.darkAccent }
    : { bg: swatch.lightBg, card: swatch.lightCard, fg: swatch.lightFg, accent: swatch.lightAccent };
}

type ThemeCardProps = {
  id: string;
  label: () => string;
  selected: () => boolean;
  swatch: ThemeSwatch | undefined;
  width: () => number;
  onPress: () => void;
};

/** Authentic miniature Orthographic Industrial palette preview card backed directly by `ely-base` tokens. */
function ThemeCard(props: ThemeCardProps) {
  const colors = () => resolveSwatch(props.swatch);
  const active = () => props.selected();
  return (
    <View
      testID={`theme-${props.id}`}
      role="button"
      focusable
      accessibilityLabel={props.label()}
      accessibilityState={{ selected: active() }}
      onPress={props.onPress}
      hoverStyle={active() ? undefined : { opacity: 0.92 }}
      activeStyle={press()}
      focusVisibleStyle={{ borderColor: token("ring") }}
      class="bg-card"
      style={{
        width: props.width(),
        borderRadius: radius.panel,
        overflow: "hidden",
        borderWidth: 2,
        borderColor: active() ? token("accent") : "transparent",
        ...tactile("border-color, opacity, transform"),
      }}
    >
      <View
        style={{
          height: SWATCH_H,
          backgroundColor: colors().bg,
          padding: space(2),
          flexDirection: "row",
          gap: space(2),
        }}
      >
        <View
          style={{
            width: "28%",
            height: "100%",
            borderRadius: space(1),
            backgroundColor: colors().card,
            padding: space(1),
            gap: space(1),
            justifyContent: "center",
          }}
        >
          <View style={{ height: 3, width: "75%", borderRadius: 2, backgroundColor: colors().fg, opacity: 0.6 }} />
          <View style={{ height: 3, width: "52%", borderRadius: 2, backgroundColor: colors().fg, opacity: 0.25 }} />
        </View>
        <View
          style={{
            flex: 1,
            height: "100%",
            borderRadius: space(1),
            backgroundColor: colors().card,
            padding: space(1),
            justifyContent: "space-between",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <View style={{ height: 3, width: "50%", borderRadius: 2, backgroundColor: colors().fg, opacity: 0.55 }} />
            <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: colors().accent }} />
          </View>
          <View style={{ height: 5, width: "36%", borderRadius: 2, backgroundColor: colors().accent }} />
        </View>
      </View>
      <View
        style={{
          height: CARD_LABEL_H,
          paddingHorizontal: space(3),
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space(2),
        }}
      >
        <Text
          class={active() ? "text-foreground" : "text-muted-foreground"}
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: type.smallStrong.size,
            lineHeight: type.smallStrong.line,
            fontWeight: active() ? type.smallStrong.weight : type.small.weight,
            numberOfLines: 1,
          }}
        >
          {props.label()}
        </Text>
        {active() ? (
          <View style={box}>
            <Icon glyph="check" size="small" variant="accent" label={null} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export type SettingsPaneProps = {
  prefs: PrefsStore;
  machines: () => readonly Machine[];
  tab: () => SettingsTab;
  /** A one-time request for the machine the pages show; the pane applies it and clears it. */
  machine?: Signal<string | null>;
  paneOpacity?: AnimatedValue;
  /** True while desktop window backdrop blur is active so Settings lets the live blurred surface show through. */
  translucent?: () => boolean;
  /** Optional back handler on phone Level 2 settings pages, rendering a back arrow beside the title. */
  onBack?: () => void;
  /** Slots filled by Connection, Agents, and Workflows pages. */
  connection?: () => JSX.Element | null;
  agents?: (machineId: () => string | null) => JSX.Element | null;
  workflows?: (machineId: () => string | null) => JSX.Element | null;
  mcp?: (machineId: () => string | null) => JSX.Element | null;
  skills?: (machineId: () => string | null) => JSX.Element | null;
  /** The shortcut table and each command's name, for the shortcuts page. */
  shortcuts?: { table: Shortcuts; label: (id: CommandId) => string };
  /** The desktop-notification switch, shown on the appearance page on desktop. */
  notify?: Notify;
  /** The version card on the appearance page; absent on iOS. */
  update?: Updates;
};

/** Main-column Settings content for the page selected in SettingsSidebar. */
export function SettingsPane(props: SettingsPaneProps) {
  const shownTab = signal<SettingsTab>(props.tab());
  const selectedMachine = signal<string | null>(null);
  effect(() => {
    const asked = props.machine?.();
    if (asked === null || asked === undefined) return;
    untracked(() => {
      selectedMachine.set(asked);
      props.machine!.set(null);
    });
  });
  const headerWidth = signal(platform.desktop ? content : 272);
  const gridWidth = signal(platform.desktop ? content - PAD * 2 : 342);
  const bodyShown = createAnimatedValue(1);
  const bodyShift = createAnimatedValue(0);
  let targetTab: SettingsTab = props.tab();
  let tabMoves = 0;

  effect(() => {
    const next = props.tab();
    untracked(() => {
      if (next === targetTab) return;
      const prev = targetTab;
      targetTab = next;
      const id = ++tabMoves;
      if (reduceMotion()) {
        bodyShift.set(0);
        if (next === shownTab()) {
          void bodyShown.timing(1, { duration: HALF_FADE });
          return;
        }
        void crossFade(bodyShown, () => id === tabMoves, () => shownTab.set(next));
      } else {
        const dir = SETTINGS_TABS.indexOf(next) >= SETTINGS_TABS.indexOf(prev) ? 1 : -1;
        const shiftMs = duration("indicator");
        shownTab.set(next);
        bodyShift.set(dir * NUDGE);
        bodyShown.set(0);
        void slide(bodyShift, 0, shiftMs);
        void slide(bodyShown, 1, shiftMs);
      }
    });
  });

  cleanup(() => {
    ++tabMoves;
  });

  const targetMachineId = computed<string | null>(() => {
    const list = props.machines();
    const chosen = selectedMachine();
    if (chosen && list.some((m) => m.id === chosen)) return chosen;
    return list.find((m) => m.online)?.id ?? list[0]?.id ?? null;
  });

  const targetMachineName = computed(() => {
    const id = targetMachineId();
    return props.machines().find((m) => m.id === id)?.name ?? "";
  });

  const machineItems = computed(() => props.machines().map((m) => ({ value: m.id, label: m.name })));
  const needsMachine = computed(() => shownTab() === "agents" || shownTab() === "workflows" || shownTab() === "mcp" || shownTab() === "skills");
  const showMachine = computed(() => needsMachine() && props.machines().length > 1);
  const stackMachine = computed(() => !platform.desktop || headerWidth() < 420);
  const inlineMachineMax = computed(() => Math.min(240, Math.max(120, Math.floor(headerWidth() * 0.42))));
  const lang = () => props.prefs.language();
  const swatches = loadSwatches();

  const cardWidth = computed(() => {
    const w = Math.max(240, gridWidth());
    const cols = w >= 520 ? 3 : 2;
    return Math.floor((w - GRID_GAP * (cols - 1)) / cols);
  });

  const renderMachinePicker = (inline: boolean) => (
    <View
      testID="settings-machine"
      style={{
        flexShrink: 1,
        minWidth: 0,
        ...(inline ? { maxWidth: inlineMachineMax(), marginRight: -space(2) } : { alignSelf: "flex-start", maxWidth: "100%" }),
        opacity: bodyShown,
      }}
    >
      <Picker
        testID="settings-machine-select"
        placement="bottom"
        label={() => t("new.machine")}
        display={targetMachineName}
        empty={() => t("new.machine.none")}
        items={machineItems}
        value={targetMachineId}
        disabled={() => props.machines().length <= 1}
        onSelect={(id) => selectedMachine.set(id)}
      />
    </View>
  );

  return (
    <View
      testID="settings-screen"
      class="flex-1"
      style={{
        minHeight: 0,
        opacity: props.paneOpacity,
        translate: props.paneOpacity && !reduceMotion() ? [0, nudge(props.paneOpacity)] : undefined,
        backgroundColor: props.translucent?.() ? undefined : token("background"),
      }}
    >
      <View style={{ paddingHorizontal: PAD, paddingTop: space(4), paddingBottom: space(2) }}>
        <View
          onLayout={(e) => {
            if (e.bounds.size.width > 0) headerWidth.set(e.bounds.size.width);
          }}
          style={{ width: "100%", maxWidth: content, alignSelf: "center", gap: space(1) }}
        >
          <View style={{ minHeight: rows.control, flexDirection: "row", alignItems: "center", gap: space(2) }}>
            {props.onBack ? (
              <View
                testID="settings-page-back"
                role="button"
                focusable
                hitSlop={8}
                accessibilityLabel={t("nav.back")}
                activeStyle={{ opacity: 0.6 }}
                focusVisibleStyle={{ backgroundColor: lit() }}
                onPress={props.onBack}
                style={{
                  width: icon.box + space(3),
                  height: icon.box + space(3),
                  marginLeft: -space(2),
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: R,
                }}
              >
                <View style={{ ...box, rotate: "180deg" }}>
                  <Icon glyph="arrowRight" size="small" variant="muted" label={null} />
                </View>
              </View>
            ) : null}
            <Text
              testID="settings-page-title"
              role="header"
              class="text-foreground"
              style={{ flex: 1, minWidth: 0, fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1, opacity: bodyShown }}
            >
              {t(TAB_LABEL_KEY[shownTab()])}
            </Text>
            {showMachine() && !stackMachine() ? renderMachinePicker(true) : null}
          </View>
          {showMachine() && stackMachine() ? renderMachinePicker(false) : null}
        </View>
      </View>

      <Scroll keyboardShouldPersistTaps="handled" class="flex-1" style={{ minHeight: 0 }}>
        <View style={{ paddingHorizontal: PAD, paddingTop: space(2), paddingBottom: space(6) }}>
          <View
            testID={`settings-page-${shownTab()}`}
            style={{ width: "100%", maxWidth: content, alignSelf: "center", opacity: bodyShown, translate: [0, bodyShift], gap: SECTION_GAP }}
          >
            {shownTab() === "connection" ? (props.connection ? props.connection() : null) : null}
            {shownTab() === "agents" ? (props.agents ? props.agents(targetMachineId) : null) : null}
            {shownTab() === "workflows" ? (props.workflows ? props.workflows(targetMachineId) : null) : null}
            {shownTab() === "mcp" ? (props.mcp ? props.mcp(targetMachineId) : null) : null}
            {shownTab() === "skills" ? (props.skills ? props.skills(targetMachineId) : null) : null}

            {shownTab() === "appearance" ? (
              <View testID="settings-appearance" style={{ gap: SECTION_GAP }}>
                <BackdropCard prefs={props.prefs} />

                {props.notify ? <NotifyCard notify={props.notify} /> : null}

                {props.update ? <UpdateCard update={props.update} /> : null}

                {props.prefs.omarchy ? (
                  <SettingsGroup>
                    <View
                      testID="theme-omarchy"
                      role="button"
                      focusable
                      accessibilityLabel={t("settings.appearance.omarchy")}
                      accessibilityState={{ selected: props.prefs.theme() === OMARCHY_THEME }}
                      onPress={() => void props.prefs.setTheme(OMARCHY_THEME)}
                      hoverStyle={{ backgroundColor: rowHover() }}
                      activeStyle={{ opacity: 0.72 }}
                      focusVisibleStyle={{ backgroundColor: rowFocus() }}
                      style={{
                        paddingHorizontal: space(4),
                        paddingVertical: platform.desktop ? space(2) : space(3),
                        minHeight: platform.desktop ? space(11) : space(13),
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space(3),
                        ...tactile("background-color, opacity"),
                      }}
                    >
                      <Text
                        class="text-foreground"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: type.body.size,
                          lineHeight: type.body.line,
                          fontWeight: props.prefs.theme() === OMARCHY_THEME ? type.bodyStrong.weight : type.body.weight,
                          numberOfLines: 1,
                        }}
                      >
                        {t("settings.appearance.omarchy")}
                      </Text>
                      {props.prefs.theme() === OMARCHY_THEME ? (
                        <View style={box}>
                          <Icon glyph="check" size="small" variant="accent" label={null} />
                        </View>
                      ) : null}
                    </View>
                    <SettingsRow label={t("settings.appearance.hook")}>
                      <ToggleSwitch
                        testID="settings-omarchy-hook"
                        accessibilityLabel={t("settings.appearance.hook")}
                        checked={props.prefs.hooked}
                        onChange={(on) => void props.prefs.setHook(on)}
                      />
                    </SettingsRow>
                  </SettingsGroup>
                ) : null}

                <View
                  testID="settings-themes"
                  onLayout={(e) => {
                    if (e.bounds.size.width > 0) gridWidth.set(e.bounds.size.width);
                  }}
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: GRID_GAP }}
                >
                  {props.prefs.themes.map((item) => (
                    <ThemeCard
                      id={item.id}
                      label={() => themeLabel(item, lang())}
                      selected={() => props.prefs.theme() === item.id}
                      swatch={swatches.get(item.id)}
                      width={cardWidth}
                      onPress={() => void props.prefs.setTheme(item.id)}
                    />
                  ))}
                </View>

                {props.prefs.themeError() !== null ? (
                  <Text
                    testID="settings-theme-error"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t("settings.appearance.failed")}
                  </Text>
                ) : null}

                {props.prefs.storageError() !== null ? (
                  <Text
                    testID="settings-storage-error"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t(props.prefs.storageError()!)}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {shownTab() === "shortcuts" && props.shortcuts ? <ShortcutsPage shortcuts={props.shortcuts.table} label={props.shortcuts.label} /> : null}

            {shownTab() === "language" ? (
              <View testID="settings-language" style={{ gap: SECTION_GAP }}>
                <SettingsGroup>
                  {(["zh-CN", "en"] as const).map((code: AppLanguage, idx) => {
                    const selected = () => lang() === code;
                    const label = () => t(code === "zh-CN" ? "settings.language.zh" : "settings.language.en");
                    return (
                      <View>
                        {idx > 0 ? <SettingsSeam /> : null}
                        <View
                          testID={`lang-${code}`}
                          role="button"
                          focusable
                          accessibilityLabel={label()}
                          accessibilityState={{ selected: selected() }}
                          onPress={() => void props.prefs.setLanguage(code)}
                          hoverStyle={{ backgroundColor: rowHover() }}
                          activeStyle={{ opacity: 0.72 }}
                          focusVisibleStyle={{ backgroundColor: rowFocus() }}
                          style={{
                            paddingHorizontal: space(4),
                            paddingVertical: platform.desktop ? space(2) : space(3),
                            minHeight: platform.desktop ? space(11) : space(13),
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: space(3),
                            ...tactile("background-color, opacity"),
                          }}
                        >
                          <Text
                            class={selected() ? "text-foreground" : "text-muted-foreground"}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: type.body.size,
                              lineHeight: type.body.line,
                              fontWeight: selected() ? type.bodyStrong.weight : type.body.weight,
                              numberOfLines: 1,
                            }}
                          >
                            {label()}
                          </Text>
                          {selected() ? (
                            <View style={box}>
                              <Icon glyph="check" size="small" variant="accent" label={null} />
                            </View>
                          ) : null}
                        </View>
                      </View>
                    );
                  })}
                </SettingsGroup>

                {props.prefs.storageError() !== null ? (
                  <Text
                    testID="settings-storage-error"
                    class="text-destructive"
                    style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t(props.prefs.storageError()!)}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      </Scroll>
    </View>
  );
}

function NotifyCard(props: { notify: Notify }) {
  const n = props.notify;
  const note = () => {
    if (n.error() !== null) return t("settings.notify.failed", { reason: n.error()! });
    if (n.wanted() && n.permission() === "denied") return t("settings.notify.denied");
    if (n.permission() === "unavailable") return t("settings.notify.unavailable");
    return null;
  };
  const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;
  return (
    <SettingsGroup testID="settings-notify">
      <View style={{ paddingHorizontal: space(4), paddingVertical: space(2), minHeight: space(11), flexDirection: "row", alignItems: "center", gap: space(4) }}>
        <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
          <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
            {t("settings.notify")}
          </Text>
          <Text class="text-muted-foreground" style={small}>
            {t("settings.notify.hint")}
          </Text>
          {note() !== null ? (
            <Text testID="settings-notify-note" class={n.error() !== null ? "text-destructive" : "text-muted-foreground"} style={small}>
              {note()}
            </Text>
          ) : null}
        </View>
        <ToggleSwitch
          testID="settings-notify-toggle"
          accessibilityLabel={t("settings.notify")}
          checked={n.wanted}
          disabled={() => !n.settled() || n.permission() === "unavailable"}
          onChange={(on) => void n.set(on)}
        />
      </View>
    </SettingsGroup>
  );
}
