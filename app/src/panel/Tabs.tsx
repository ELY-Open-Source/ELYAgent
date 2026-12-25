import { computed, createAnimatedValue, effect, reduceMotion, Text, untracked, View, type AnimatedValue, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import type { IconGlyph } from "ely/ui";
import { rowFocus, rowHover, tip } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, fade, NUDGE, slide, tactile } from "../ui/motion";
import { textWidth } from "../tree/model";
import { icon, radius, space, type } from "../ui/tokens";
import { CONTROL, PANEL_MODES, type PanelMode } from "./model";

const GLYPH: Record<PanelMode, IconGlyph> = { changes: "edit", files: "file", workers: "grid", followup: "chat" };
export const LABEL = { changes: "panel.mode.changes", files: "panel.mode.files", workers: "panel.mode.workers", followup: "panel.mode.followup" } as const;
const countText = (n: number) => (n > 99 ? "99+" : n > 0 ? String(n) : "");

const tabLabel = (mode: PanelMode): string => t(LABEL[mode]);

const WITHOUT_WORKERS = PANEL_MODES.filter((mode) => mode !== "workers");

/** The tabs a session shows and the open one: Workers only while it has some, else Changes takes its place; the underline glides to a new tab and the body fades in from a nudge toward it (A54). */
export function panelTabs(props: { mode: () => PanelMode; onMode: (mode: PanelMode) => void; hasWorkers?: () => boolean }) {
  const modes = computed(() => (props.hasWorkers?.() ? PANEL_MODES : WITHOUT_WORKERS));
  const mode = computed<PanelMode>(() => (modes().includes(props.mode()) ? props.mode() : "changes"));
  // The owner's tab follows, so a Worker that starts later does not bring its tab back to the front.
  effect(() => {
    const shownMode = mode();
    if (shownMode !== props.mode()) untracked(() => props.onMode(shownMode));
  });
  let prev = untracked(mode);
  const pill = createAnimatedValue(untracked(modes).indexOf(prev));
  const shown = createAnimatedValue(1);
  const shift = createAnimatedValue(0);
  effect(() => {
    const next = mode();
    const to = modes().indexOf(next);
    if (next === prev) {
      pill.set(to);
      return;
    }
    const forward = PANEL_MODES.indexOf(next) > PANEL_MODES.indexOf(prev);
    prev = next;
    shown.set(0);
    if (reduceMotion()) {
      shift.set(0);
      pill.set(to);
      void fade(shown, 1);
      return;
    }
    const ms = duration("indicator");
    shift.set((forward ? 1 : -1) * NUDGE);
    void slide(pill, to, ms);
    void slide(shift, 0, ms);
    void slide(shown, 1, ms);
  });
  return { modes, mode, pill, shown, shift };
}

/** The panel tabs in one row, sharing the width they are given. */
export function TabBar(props: {
  modes: () => readonly PanelMode[];
  mode: () => PanelMode;
  onSelect: (mode: PanelMode) => void;
  width: () => number;
  pill: AnimatedValue;
  focusable: () => boolean;
  /** What a tab has to tell, shown after its name when above 0. */
  counts?: (mode: PanelMode) => number;
  tabRef?: (mode: PanelMode, ref: ViewRef | undefined) => void;
}) {
  const tab = () => Math.max(CONTROL, Math.floor(props.width() / props.modes().length));
  /** What a tab takes to show its icon, name and count whole. */
  const need = (m: PanelMode) => {
    const count = countText(props.counts?.(m) ?? 0);
    return icon.box + space(1) + textWidth(tabLabel(m)) + (count ? space(1) + textWidth(count) : 0);
  };
  /** The names show while every tab has room for its own; else the icons alone, with the names as tooltips. */
  const named = () => props.modes().every((m) => need(m) <= tab());
  return (
    <View testID="panel-tabs" role="tablist" style={{ position: "relative", flexDirection: "row", alignItems: "center", width: tab() * props.modes().length, height: CONTROL }}>
      <View
        testID="panel-tab-pill"
        class="bg-accent"
        style={{
          position: "absolute",
          left: space(2),
          bottom: 0,
          width: Math.max(space(4), tab() - space(4)),
          height: 2,
          borderRadius: 1,
          translate: [props.pill.interpolate({ inputRange: [0, 1], outputRange: [0, tab()], extrapolate: "extend" }), 0],
        }}
      />
      {PANEL_MODES.map((mode) => {
        const on = () => props.mode() === mode;
        const n = () => props.counts?.(mode) ?? 0;
        const label = () => (n() > 0 ? `${tabLabel(mode)}, ${n()}` : tabLabel(mode));
        return (
          <>
            {props.modes().includes(mode) ? (
              <View
                ref={(r) => props.tabRef?.(mode, r)}
                testID={`panel-tab-${mode}`}
                role="tab"
                focusable={props.focusable()}
                accessibilityLabel={label()}
                accessibilityState={{ selected: on() }}
                tooltip={named() ? undefined : tip(label())}
                hoverStyle={on() ? undefined : { backgroundColor: rowHover() }}
                activeStyle={{ opacity: 0.78 }}
                focusVisibleStyle={{ backgroundColor: rowFocus() }}
                onPress={() => props.onSelect(mode)}
                style={{
                  width: tab(),
                  height: CONTROL,
                  borderRadius: radius.control,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space(1),
                  overflow: "hidden",
                  ...tactile("background-color, opacity"),
                }}
              >
                <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                  <Icon glyph={GLYPH[mode]} variant={on() ? "accent" : "muted"} size="small" label={null} />
                </View>
                {named() ? (
                  <Text
                    testID={`panel-name-${mode}`}
                    class={on() ? "text-foreground" : "text-muted-foreground"}
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      fontSize: type.small.size,
                      lineHeight: type.small.line,
                      fontWeight: on() ? type.smallStrong.weight : type.small.weight,
                      numberOfLines: 1,
                    }}
                  >
                    {tabLabel(mode)}
                  </Text>
                ) : null}
                {n() > 0 ? (
                  <Text testID={`panel-count-${mode}`} class="text-muted-foreground" style={{ flexShrink: 0, fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"], numberOfLines: 1 }}>
                    {countText(n())}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </>
        );
      })}
    </View>
  );
}
