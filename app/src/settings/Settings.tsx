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
} from "nsh";
import { t } from "nsh/i18n";
import { Picker } from "../composer/Picker";
import type { Machine } from "../protocol/Machine";
import { escapeLayer } from "../ui/escape";
import { Highlight, type Spot } from "../ui/highlight";
import { Icon } from "../ui/kit";
import { crossFade, curve, duration, early, glide, late, press, tactile } from "../ui/motion";
import { content, icon, radius, row as rows, space, type } from "../ui/tokens";
import { BackdropCard } from "./BackdropCard";
import { rowFocus, rowHover, SettingsGroup, SettingsRow, SettingsSeam, ToggleSwitch } from "./controls";
import { OMARCHY_THEME, themeLabel, type AppLanguage, type PrefsStore } from "./prefs";

export const SETTINGS_TABS = ["connection", "agents", "workflows", "appearance", "language"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** Shared-element key pairing the sidebar's bottom Settings row text with the Settings sidebar heading. */
export const SETTINGS_SHARE = "settings:title";

const TAB_LABEL_KEY = {
  connection: "settings.tab.connection",
  agents: "settings.tab.agents",
  workflows: "settings.tab.workflows",
  appearance: "settings.tab.appearance",
  language: "settings.tab.language",
} as const;

const TAB_GLYPH: Record<SettingsTab, IconGlyph> = {
  connection: "link",
  agents: "command",
  workflows: "loop",
  appearance: "eyedropper",
  language: "type",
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
  titleScale: AnimatedValue;
  returnScale: AnimatedValue;
  select: (tab: SettingsTab) => void;
  show: (tab?: SettingsTab) => void;
  close: (after?: () => void, immediate?: boolean) => void;
  /** Claims focus restoration when a lower layer closes while the tree is still parked during reduced-motion close. */
  deferFocus: (fn: () => void) => boolean;
};

/** Coordinates the session <-> settings transition across both columns, shared title scale, early/late fades, and 150 ms reduced-motion cross-fade. */
export function createSettingsNav(options?: { open?: boolean; tab?: SettingsTab; onEscape?: () => void }): SettingsNav {
  const startOpen = options?.open ?? false;
  const open = signal(startOpen);
  const wanted = signal(startOpen);
  const tab = signal<SettingsTab>(options?.tab ?? "appearance");
  const treeParked = signal(startOpen);
  const navMounted = signal(startOpen);
  const treeOpacity = createAnimatedValue(startOpen ? 0 : 1);
  const navOpacity = createAnimatedValue(startOpen ? 1 : 0);
  const titleScale = createAnimatedValue(1);
  const returnScale = createAnimatedValue(1);
  let moves = 0;
  let pendingAfter: (() => void) | undefined;

  const deferFocus = (fn: () => void): boolean => {
    if (!treeParked() || wanted()) return false;
    pendingAfter = fn;
    return true;
  };

  const show = (nextTab?: SettingsTab) => {
    if (wanted()) return;
    wanted.set(true);
    pendingAfter = undefined;
    const id = ++moves;
    const ms = duration("sheet");
    if (open()) {
      // Interrupted during Settings' fade-out half: restore Settings without unmounting.
      if (nextTab !== undefined) tab.set(nextTab);
      titleScale.set(1);
      returnScale.set(1);
      void navOpacity.timing(1, { duration: HALF_FADE });
      return;
    }
    const targetTab = nextTab ?? "appearance";
    if (reduceMotion()) {
      titleScale.set(1);
      returnScale.set(1);
      void treeOpacity.timing(0, { duration: HALF_FADE }).then(() => {
        if (id !== moves) return;
        batch(() => {
          tab.set(targetTab);
          open.set(true);
          navMounted.set(true);
          treeParked.set(true);
        });
        navOpacity.set(0);
        void navOpacity.timing(1, { duration: HALF_FADE });
      });
      return;
    }

    const interrupting = navMounted();
    batch(() => {
      tab.set(targetTab);
      open.set(true);
      navMounted.set(true);
      treeParked.set(false);
    });
    titleScale.set(type.body.size / type.title.size);
    returnScale.set(1);
    void glide(titleScale, 1, ms);
    if (interrupting) {
      void navOpacity.timing(1, { duration: ms * 0.5, easing: "easeOut" });
    } else {
      navOpacity.set(0);
      void late(navOpacity, ms);
    }
    void early(treeOpacity, ms).then(() => {
      if (id === moves && open()) treeParked.set(true);
    });
  };

  const close = (after?: () => void, immediate = false) => {
    if (!wanted() && !open()) return;
    wanted.set(false);
    pendingAfter = undefined;
    const id = ++moves;
    const ms = duration("sheet");
    if (immediate) {
      batch(() => {
        open.set(false);
        navMounted.set(false);
        treeParked.set(false);
      });
      titleScale.set(1);
      returnScale.set(1);
      treeOpacity.set(1);
      navOpacity.set(0);
      after?.();
      return;
    }
    if (!open()) {
      // Interrupted during Session's fade-out half: restore Session without swapping.
      titleScale.set(1);
      returnScale.set(1);
      void treeOpacity.timing(1, { duration: HALF_FADE });
      after?.();
      return;
    }
    if (reduceMotion()) {
      titleScale.set(1);
      returnScale.set(1);
      pendingAfter = after;
      void navOpacity.timing(0, { duration: HALF_FADE }).then(() => {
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
        void treeOpacity.timing(1, { duration: HALF_FADE });
      });
      return;
    }

    const wasParked = treeParked();
    batch(() => {
      open.set(false);
      treeParked.set(false);
    });
    after?.();
    returnScale.set(type.title.size / type.body.size);
    titleScale.set(1);
    void glide(returnScale, 1, ms);
    if (wasParked) {
      treeOpacity.set(0);
      void late(treeOpacity, ms);
    } else {
      void treeOpacity.timing(1, { duration: ms * 0.5, easing: "easeOut" });
    }
    void early(navOpacity, ms).then(() => {
      if (id === moves && !open()) navMounted.set(false);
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
    titleScale,
    returnScale,
    select: (next) => tab.set(next),
    show,
    close,
    deferFocus,
  };
}

export type SettingsSidebarProps = {
  /** False while fading out on close so sharedElement detaches and focus/input stop while Highlight keeps running. */
  active: () => boolean;
  /** True on phone when Settings directory stays mounted under a Settings Level 2 page so the heading stays visible on swipe-back. */
  covered?: () => boolean;
  tab: () => SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
  chromeOpacity?: AnimatedValue;
  titleScale?: AnimatedValue;
  /** False on phone Level 1 settings directory where rows push Level 2 pages instead of highlighting one beside it. */
  showSelection?: boolean;
  /** Optional shared-element key per row for phone Level 1 -> Level 2 settings page title continuity. */
  pageShare?: (tab: SettingsTab) => string | undefined;
  /** Optional scale animated value for a row label returning from a phone Level 2 settings page. */
  pageReturnScale?: AnimatedValue;
  returningTab?: () => SettingsTab | null;
};

/** Left sidebar directory when Settings is open: back button + shared "Settings" heading + 5 icon-aligned vertical pages with liquid highlight. */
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

  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));

  const view = (
    <View testID="settings-sidebar" style={{ flex: 1, minHeight: 0, gap: space(2) }}>
      <View style={{ height: rows.control, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(2) }}>
        <View
          style={{
            width: icon.box + space(2),
            height: icon.box + space(2),
            marginLeft: -space(1),
            marginRight: -space(1),
            opacity: props.chromeOpacity,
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
          style={{ flex: 1, minWidth: 0, opacity: reduceMotion() ? props.chromeOpacity : 1 }}
        >
          {reduceMotion() ? (
            <Text class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}>
              {t("settings.title")}
            </Text>
          ) : props.active() ? (
            <View sharedElement={SETTINGS_SHARE} sharedTransition={transition()} style={{ overflow: "hidden" }}>
              <View style={props.titleScale ? { transformOrigin: "left center", scale: props.titleScale } : undefined}>
                <Text class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}>
                  {t("settings.title")}
                </Text>
              </View>
            </View>
          ) : props.covered?.() ? (
            <Text class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}>
              {t("settings.title")}
            </Text>
          ) : null}
        </View>
      </View>

      <View testID="settings-tabs" role="tablist" style={{ position: "relative", opacity: props.chromeOpacity }}>
        {props.showSelection !== false ? <Highlight testID="settings-tab-pill" target={spot} /> : null}
        {SETTINGS_TABS.map((item) => {
          const selected = () => props.showSelection !== false && props.tab() === item;
          const share = () => (reduceMotion() ? undefined : props.pageShare?.(item));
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
              {share() ? (
                <View sharedElement={share()} sharedTransition={transition()} style={{ overflow: "hidden", flex: 1, minWidth: 0 }}>
                  <View
                    style={
                      props.pageReturnScale && props.returningTab?.() === item
                        ? { transformOrigin: "left center", scale: props.pageReturnScale }
                        : undefined
                    }
                  >
                    {labelNode()}
                  </View>
                </View>
              ) : (
                <View style={{ flex: 1, minWidth: 0 }}>{labelNode()}</View>
              )}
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
  paneOpacity?: AnimatedValue;
  /** True while desktop window backdrop blur is active so Settings lets the live blurred surface show through. */
  translucent?: () => boolean;
  /** Optional back handler on phone Level 2 settings pages, rendering a back arrow beside the title. */
  onBack?: () => void;
  /** Optional shared-element key pairing the tapped Settings directory row with this page's heading. */
  titleShare?: () => string | undefined;
  titleScale?: AnimatedValue;
  contentOpacity?: AnimatedValue;
  /** Slots filled by Connection, Agents, and Workflows pages. */
  connection?: () => JSX.Element | null;
  agents?: (machineId: () => string | null) => JSX.Element | null;
  workflows?: (machineId: () => string | null) => JSX.Element | null;
};

/** Main-column Settings content for the page selected in SettingsSidebar. */
export function SettingsPane(props: SettingsPaneProps) {
  const shownTab = signal<SettingsTab>(props.tab());
  const selectedMachine = signal<string | null>(null);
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
        const shiftMs = Math.round(duration("sheet") * 0.7);
        shownTab.set(next);
        bodyShift.set(dir * 8);
        bodyShown.set(0.3);
        void glide(bodyShift, 0, shiftMs);
        void glide(bodyShown, 1, shiftMs);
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
  const titleTransition = () => (reduceMotion() ? null : curve(duration("screen")));
  const titleShare = () => (reduceMotion() ? undefined : props.titleShare?.());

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
        opacity: props.contentOpacity ?? bodyShown,
      }}
    >
      <Picker
        testID="settings-machine-select"
        sharedId="settings:machine"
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
                  opacity: props.contentOpacity,
                }}
              >
                <View style={{ ...box, rotate: "180deg" }}>
                  <Icon glyph="arrowRight" size="small" variant="muted" label={null} />
                </View>
              </View>
            ) : null}
            {titleShare() ? (
              <View sharedElement={titleShare()} sharedTransition={titleTransition()} style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
                <View style={props.titleScale ? { transformOrigin: "left center", scale: props.titleScale } : undefined}>
                  <Text
                    testID="settings-page-title"
                    role="header"
                    class="text-foreground"
                    style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1, opacity: bodyShown }}
                  >
                    {t(TAB_LABEL_KEY[shownTab()])}
                  </Text>
                </View>
              </View>
            ) : (
              <Text
                testID="settings-page-title"
                role="header"
                class="text-foreground"
                style={{ flex: 1, minWidth: 0, fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1, opacity: bodyShown }}
              >
                {t(TAB_LABEL_KEY[shownTab()])}
              </Text>
            )}
            {showMachine() && !stackMachine() ? renderMachinePicker(true) : null}
          </View>
          {showMachine() && stackMachine() ? renderMachinePicker(false) : null}
        </View>
      </View>

      <Scroll keyboardShouldPersistTaps="handled" class="flex-1" style={{ minHeight: 0, opacity: props.contentOpacity }}>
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
