import type { IconGlyph } from "ely/ui";
import { batch, cleanup, computed, createAnimatedValue, effect, platform, reduceMotion, setAccessibilityFocus, signal, Text, token, View, type AnimatedValue, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { escapeLayer } from "../ui/escape";
import { Highlight, type Spot } from "../ui/highlight";
import { Icon } from "../ui/kit";
import { duration, nudge, press, slide, tactile } from "../ui/motion";
import { icon, row as rows, space, type } from "../ui/tokens";

const ALL_TABS = ["connection", "agents", "workflows", "mcp", "skills", "appearance", "general", "shortcuts"] as const;
export type SettingsTab = (typeof ALL_TABS)[number];
/** The pages this platform shows: shortcuts only on desktop. */
export const SETTINGS_TABS: readonly SettingsTab[] = ALL_TABS.filter((tab) => tab !== "shortcuts" || platform.desktop);

export const TAB_LABEL_KEY = {
  connection: "settings.tab.connection",
  agents: "settings.tab.agents",
  workflows: "settings.tab.workflows",
  mcp: "settings.tab.mcp",
  skills: "settings.tab.skills",
  appearance: "settings.tab.appearance",
  general: "settings.tab.general",
  shortcuts: "settings.tab.shortcuts",
} as const;

const TAB_GLYPH: Record<SettingsTab, IconGlyph> = {
  connection: "link",
  agents: "command",
  workflows: "loop",
  mcp: "grid",
  skills: "flash",
  appearance: "eyedropper",
  general: "settings",
  shortcuts: "keyboard",
};

export const R = space(1);
export const HALF_FADE = 75;
const NAV_ROW = platform.desktop ? rows.text : space(11);
/** The first page about the app rather than the machine: a gap sets those apart. */
const APP_PAGES: SettingsTab = "appearance";
const GROUP_GAP = space(4);
export const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;
const wash = () => `${token("muted").slice(0, 7)}80`;
export const lit = () => token("muted");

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

/** The pages that show one machine's settings. */
export const ofMachine = (tab: SettingsTab) => tab === "agents" || tab === "workflows" || tab === "mcp" || tab === "skills";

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

/** Left sidebar directory when Settings is open: back button + "Settings" heading + the icon-aligned vertical pages with a sliding highlight. */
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
      return { key: current, y: Math.max(0, idx) * NAV_ROW + (idx >= SETTINGS_TABS.indexOf(APP_PAGES) ? GROUP_GAP : 0), h: NAV_ROW };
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
                marginTop: item === APP_PAGES ? GROUP_GAP : 0,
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
