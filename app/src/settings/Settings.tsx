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
import { hairline, rowFocus, rowHover, SettingsGroup, SettingsRow, ToggleSwitch } from "./controls";
import { OMARCHY_THEME, themeLabel, type AppLanguage, type PrefsStore } from "./prefs";
import { box, HALF_FADE, lit, R, SETTINGS_TABS, TAB_LABEL_KEY, type SettingsTab } from "./SettingsNav";

const PAD = platform.desktop ? space(4) : space(6);
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const GRID_GAP = space(3);
/** Each language under its own name, whatever language the app shows. */
const LANGUAGES: readonly { code: AppLanguage; name: string }[] = [
  { code: "zh-CN", name: "中文" },
  { code: "en", name: "English" },
];

let cachedSwatches: ReadonlyMap<string, ThemeSwatch> | null = null;
function loadSwatches(): ReadonlyMap<string, ThemeSwatch> {
  if (cachedSwatches) return cachedSwatches;
  const map = new Map<string, ThemeSwatch>();
  for (const s of AppThemes.swatches()) map.set(s.id, s);
  cachedSwatches = map;
  return map;
}

type ThemeCardProps = {
  id: string;
  label: () => string;
  selected: () => boolean;
  swatch: ThemeSwatch;
  width: () => number;
  onPress: () => void;
};

/** One palette: a small square of its background and accent in the appearance shown now, and its name. */
function ThemeCard(props: ThemeCardProps) {
  const dark = () => colorScheme() === "dark";
  return (
    <View
      testID={`theme-${props.id}`}
      role="button"
      focusable
      accessibilityLabel={props.label()}
      accessibilityState={{ selected: props.selected() }}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: rowHover() }}
      activeStyle={press()}
      focusVisibleStyle={{ backgroundColor: rowFocus() }}
      style={{
        width: props.width(),
        minHeight: platform.desktop ? space(11) : space(13),
        paddingHorizontal: platform.desktop ? space(3) : space(2),
        borderRadius: radius.panel,
        borderWidth: 2,
        borderColor: props.selected() ? token("accent") : "transparent",
        flexDirection: "row",
        alignItems: "center",
        gap: space(2),
        ...tactile("background-color, border-color, opacity, transform"),
      }}
    >
      <View
        testID={`theme-swatch-${props.id}`}
        style={{
          width: space(6),
          height: space(6),
          borderRadius: radius.control,
          borderWidth: 1,
          borderColor: hairline(),
          backgroundColor: dark() ? props.swatch.darkBg : props.swatch.lightBg,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View testID={`theme-accent-${props.id}`} style={{ width: space(3), height: space(3), borderRadius: radius.key, backgroundColor: dark() ? props.swatch.darkAccent : props.swatch.lightAccent }} />
      </View>
      <Text
        class={props.selected() ? "text-foreground" : "text-muted-foreground"}
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: type.body.size,
          lineHeight: type.body.line,
          fontWeight: props.selected() ? type.bodyStrong.weight : type.body.weight,
          numberOfLines: 1,
        }}
      >
        {props.label()}
      </Text>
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
  /** The desktop-notification switch, shown on the general page on desktop. */
  notify?: Notify;
  /** The version card on the general page; absent on iOS. */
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
    const cols = w >= 520 ? 3 : w >= 340 ? 2 : 1;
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
                        borderRadius: radius.panel,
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
                      swatch={swatches.get(item.id)!}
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

            {shownTab() === "general" ? (
              <View testID="settings-general" style={{ gap: SECTION_GAP }}>
                <SettingsGroup testID="settings-language">
                  <Text
                    role="header"
                    class="text-muted-foreground"
                    style={{ paddingHorizontal: space(4), paddingVertical: space(1), fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}
                  >
                    {t("settings.tab.language")}
                  </Text>
                  {LANGUAGES.map(({ code, name }) => {
                    const selected = () => lang() === code;
                    return (
                      <View
                        testID={`lang-${code}`}
                        role="button"
                        focusable
                        accessibilityLabel={name}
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
                          borderRadius: radius.panel,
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
                          {name}
                        </Text>
                        {selected() ? (
                          <View style={box}>
                            <Icon glyph="check" size="small" variant="accent" label={null} />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </SettingsGroup>

                {props.notify ? <NotifyCard notify={props.notify} /> : null}

                {props.update ? <UpdateCard update={props.update} /> : null}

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
          <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("settings.notify")}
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
