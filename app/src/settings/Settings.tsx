import { AppThemes, type ThemeSwatch } from "ely/app";
import type { IconGlyph } from "ely/ui";
import {
  batch,
  cleanup,
  colorScheme,
  computed,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  Scroll,
  setAccessibilityFocus,
  signal,
  Text,
  token,
  untracked,
  View,
  type AnimatedValue,
  type JSX,
  type ViewRef,
  type Signal,
} from "nsh";
import { t } from "nsh/i18n";
import { Picker } from "../composer/Picker";
import type { CommandId, Shortcuts } from "../commands/shortcuts";
import type { Notify } from "../net/notify";
import type { UpdateCheck } from "../net/update";
import type { Machine } from "../protocol/Machine";
import { escapeLayer } from "../ui/escape";
import { Highlight, type Spot } from "../ui/highlight";
import { Icon } from "../ui/kit";
import { crossFade, duration, NUDGE, nudge, press, slide, tactile } from "../ui/motion";
import { content, icon, radius, row as rows, space, type } from "../ui/tokens";
import { BackdropCard } from "./BackdropCard";
import { UpdateCard } from "./UpdateCard";
import { ShortcutsPage } from "./ShortcutsPage";
import { rowFocus, rowHover, SettingsGroup, SettingsRow, SettingsSeam, ToggleSwitch } from "./controls";
import { OMARCHY_THEME, themeLabel, type AppLanguage, type PrefsStore } from "./prefs";

const ALL_TABS = ["connection", "agents", "workflows", "appearance", "language", "shortcuts"] as const;
export type SettingsTab = (typeof ALL_TABS)[number];
/** The pages this platform shows: shortcuts only on desktop. */
const SETTINGS_TABS: readonly SettingsTab[] = ALL_TABS.filter((tab) => tab !== "shortcuts" || platform.desktop);

export const TAB_LABEL_KEY = {
  connection: "settings.tab.connection",
  agents: "settings.tab.agents",
  workflows: "settings.tab.workflows",
  appearance: "settings.tab.appearance",
  language: "settings.tab.language",
  shortcuts: "settings.tab.shortcuts",
} as const;

const TAB_GLYPH: Record<SettingsTab, IconGlyph> = {
  connection: "link",
  agents: "command",
  workflows: "loop",
  appearance: "eyedropper",
  language: "type",
  shortcuts: "keyboard",
};

const R = space(1);
const HALF_FADE = 75;
const PAD = platform.desktop ? space(4) : space(6);
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const GRID_GAP = space(3);
const NAV_ROW = platform.desktop ? rows.text : space(11);
const SWATCH_H = platform.desktop ? space(12) : space(14);
const CARD_LABEL_H = platform.desktop ? space(9) : space(10);
const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;
const wash = () => `${token("muted").slice(0, 7)}80`;
const lit = () => token("muted");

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

export type SettingsNav = {
  /** Whether Settings is currently the active (interactive) view. */
  open: () => boolean;
  /** Target open state, including during the fade-out half of a reduced-motion cross-fade. */
  wanted: () => boolean;
  tab: () => SettingsTab;
  /** True once the session sidebar and conversation pane have faded out and can take display:"none". */
  treeParked: () => boolean;
  /** True while SettingsSidebar and SettingsPane are mounted (active or fading out on close). */
  navMounted: () => boolean;
  treeOpacity: AnimatedValue;
  navOpacity: AnimatedValue;
  select: (tab: SettingsTab) => void;
  show: (tab?: SettingsTab) => void;
  close: (after?: () => void, immediate?: boolean) => void;
  /** Claims focus restoration when a lower layer closes while the tree is still parked during reduced-motion close. */
  deferFocus: (fn: () => void) => boolean;
};

/** Coordinates the session <-> settings transition across both columns: the leaving column fades out, then the arriving one fades in with a nudge (A54); reduced motion cross-fades. */
export function createSettingsNav(options?: { open?: boolean; tab?: SettingsTab; onEscape?: () => void }): SettingsNav {
  const startOpen = options?.open ?? false;
  const open = signal(startOpen);
  const wanted = signal(startOpen);
  const tab = signal<SettingsTab>(options?.tab ?? "appearance");
  const treeParked = signal(startOpen);
  const navMounted = signal(startOpen);
  const treeOpacity = createAnimatedValue(startOpen ? 0 : 1);
  const navOpacity = createAnimatedValue(startOpen ? 1 : 0);
  let moves = 0;
  let pendingAfter: (() => void) | undefined;

  const deferFocus = (fn: () => void): boolean => {
    if (!treeParked() || wanted()) return false;
    pendingAfter = fn;
    return true;
  };

  /** One half of the swap: the leaving column fades out whole, then the arriving one fades in (A54, each half timed alone). */
  const half = (value: AnimatedValue, to: number) =>
    reduceMotion() ? value.timing(to, { duration: HALF_FADE }) : slide(value, to, duration("indicator"));

  const show = (nextTab?: SettingsTab) => {
    if (wanted()) return;
    wanted.set(true);
    pendingAfter = undefined;
    const id = ++moves;
    if (open()) {
      // Interrupted during Settings' fade-out half: restore Settings without unmounting.
      if (nextTab !== undefined) tab.set(nextTab);
      void half(navOpacity, 1);
      return;
    }
    tab.set(nextTab ?? "appearance");
    void half(treeOpacity, 0).then(() => {
      if (id !== moves) return;
      batch(() => {
        open.set(true);
        navMounted.set(true);
        treeParked.set(true);
      });
      navOpacity.set(0);
      void half(navOpacity, 1);
    });
  };

  const close = (after?: () => void, immediate = false) => {
    if (!wanted() && !open()) return;
    wanted.set(false);
    pendingAfter = undefined;
    const id = ++moves;
    if (immediate) {
      batch(() => {
        open.set(false);
        navMounted.set(false);
        treeParked.set(false);
      });
      treeOpacity.set(1);
      navOpacity.set(0);
      after?.();
      return;
    }
    if (!open()) {
      // Interrupted during Session's fade-out half: restore Session without swapping.
      void half(treeOpacity, 1);
      after?.();
      return;
    }
    pendingAfter = after;
    void half(navOpacity, 0).then(() => {
      if (id !== moves) return;
      const run = pendingAfter;
      pendingAfter = undefined;
      batch(() => {
        open.set(false);
        navMounted.set(false);
        treeParked.set(false);
      });
      run?.();
      treeOpacity.set(0);
      void half(treeOpacity, 1);
    });
  };

  /** Escape ownership follows wanted so reduced-motion's 75 ms fade-out window stays on top of lower layers. */
  effect(() => {
    if (wanted()) escapeLayer({ close: () => (options?.onEscape ? options.onEscape() : close()), text: false });
  });

  cleanup(() => {
    ++moves;
    pendingAfter = undefined;
  });

  return {
    open,
    wanted,
    tab,
    treeParked,
    navMounted,
    treeOpacity,
    navOpacity,
    select: (next) => tab.set(next),
    show,
    close,
    deferFocus,
  };
}

export type SettingsSidebarProps = {
  /** False while fading out on close so focus and input stop while Highlight keeps running. */
  active: () => boolean;
  tab: () => SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
  chromeOpacity?: AnimatedValue;
  /** False on phone Level 1 settings directory where rows push Level 2 pages instead of highlighting one beside it. */
  showSelection?: boolean;
};

/** Left sidebar directory when Settings is open: back button + "Settings" heading + 5 icon-aligned vertical pages with a sliding highlight. */
export function SettingsSidebar(props: SettingsSidebarProps) {
  let headingRef: ViewRef | undefined;
  const focusHeading = () => {
    if (!headingRef) return;
    headingRef.focus();
    setAccessibilityFocus(headingRef);
  };

  const spot = computed<Spot>(
    () => {
      const current = props.tab();
      const idx = SETTINGS_TABS.indexOf(current);
      return { key: current, y: Math.max(0, idx) * NAV_ROW, h: NAV_ROW };
    },
    { equals: (a, b) => a.key === b.key && a.y === b.y && a.h === b.h },
  );

  const view = (
    <View
      testID="settings-sidebar"
      style={{ flex: 1, minHeight: 0, gap: space(2), opacity: props.chromeOpacity, translate: props.chromeOpacity && !reduceMotion() ? [0, nudge(props.chromeOpacity)] : undefined }}
    >
      <View style={{ height: rows.control, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(2) }}>
        <View
          style={{
            width: icon.box + space(2),
            height: icon.box + space(2),
            marginLeft: -space(1),
            marginRight: -space(1),
          }}
        >
          <View
            testID="settings-close"
            role="button"
            focusable={props.active()}
            disabled={!props.active()}
            accessibilityLabel={t("settings.close")}
            hoverStyle={props.active() ? { backgroundColor: wash() } : undefined}
            activeStyle={props.active() ? press() : undefined}
            focusVisibleStyle={{ backgroundColor: lit() }}
            onPress={() => {
              if (props.active()) props.onClose();
            }}
            style={{
              width: "100%",
              height: "100%",
              alignItems: "center",
              justifyContent: "center",
              borderRadius: R,
              ...tactile("background-color, opacity, transform"),
            }}
          >
            <View style={{ ...box, rotate: "180deg" }}>
              <Icon glyph="arrowRight" size="small" variant="muted" label={null} />
            </View>
          </View>
        </View>
        <View
          ref={(el) => {
            headingRef = el;
          }}
          testID="settings-title"
          focusable={props.active()}
          role="header"
          accessibilityLabel={t("settings.title")}
          class="focus-visible:text-ring"
          style={{ flex: 1, minWidth: 0 }}
        >
          <Text class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}>
            {t("settings.title")}
          </Text>
        </View>
      </View>

      <View testID="settings-tabs" role="tablist" style={{ position: "relative" }}>
        {props.showSelection !== false ? <Highlight testID="settings-tab-pill" target={spot} /> : null}
        {SETTINGS_TABS.map((item) => {
          const selected = () => props.showSelection !== false && props.tab() === item;
          const labelNode = () => (
            <Text
              class={selected() || props.showSelection === false ? "text-foreground" : "text-muted-foreground"}
              style={{
                fontSize: type.body.size,
                lineHeight: type.body.line,
                fontWeight: selected() ? type.bodyStrong.weight : type.body.weight,
                numberOfLines: 1,
              }}
            >
              {t(TAB_LABEL_KEY[item])}
            </Text>
          );
          return (
            <View
              testID={`settings-tab-${item}`}
              role="tab"
              focusable={props.active()}
              disabled={!props.active()}
              accessibilityLabel={t(TAB_LABEL_KEY[item])}
              accessibilityState={{ selected: selected() }}
              onPress={() => {
                if (props.active()) props.onSelect(item);
              }}
              hoverStyle={!props.active() || selected() ? undefined : { backgroundColor: wash() }}
              activeStyle={props.active() ? { opacity: 0.78 } : undefined}
              focusVisibleStyle={{ backgroundColor: lit() }}
              class={selected() || props.showSelection === false ? "text-foreground" : "text-muted-foreground"}
              style={{
                height: NAV_ROW,
                flexDirection: "row",
                alignItems: "center",
                gap: space(2),
                paddingHorizontal: space(2),
                borderRadius: R,
                ...tactile("background-color, opacity"),
              }}
            >
              <View style={box}>
                <Icon glyph={TAB_GLYPH[item]} size="small" variant={selected() || props.showSelection === false ? "current" : "muted"} label={null} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>{labelNode()}</View>
            </View>
          );
        })}
      </View>
    </View>
  );

  effect(() => {
    if (props.active()) focusHeading();
  });

  return view;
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
  /** The shortcut table and each command's name, for the shortcuts page. */
  shortcuts?: { table: Shortcuts; label: (id: CommandId) => string };
  /** The desktop-notification switch, shown on the appearance page on desktop. */
  notify?: Notify;
  /** The update check against GitHub Releases, shown on the appearance page on desktop. */
  update?: UpdateCheck;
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
  const needsMachine = computed(() => shownTab() === "agents" || shownTab() === "workflows");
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
