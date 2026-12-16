import { createAnimatedValue, effect, reduceMotion, Text, untracked, View, type AnimatedValue, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import type { IconGlyph } from "ely/ui";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, fade, NUDGE, slide, tactile } from "../ui/motion";
import { icon, radius, space, type } from "../ui/tokens";
import { CONTROL, PANEL_MODES, type PanelMode } from "./model";

const GLYPH: Record<PanelMode, IconGlyph> = { changes: "edit", files: "file", workers: "grid", followup: "chat" };
export const LABEL = { changes: "panel.mode.changes", files: "panel.mode.files", workers: "panel.mode.workers", followup: "panel.mode.followup" } as const;
/** The narrowest tab that shows its name beside its icon; narrower tabs show the icon and the name as a tooltip. */
const LABEL_MIN = 76;

export const tabLabel = (mode: PanelMode): string => t(LABEL[mode]);

/** A tab change: the underline glides to the new tab and the body fades in from a nudge toward it (A54). */
export function tabMotion(mode: () => PanelMode) {
  let prev = untracked(mode);
  const pill = createAnimatedValue(PANEL_MODES.indexOf(prev));
  const shown = createAnimatedValue(1);
  const shift = createAnimatedValue(0);
  effect(() => {
    const next = mode();
    if (next === prev) return;
    const from = PANEL_MODES.indexOf(prev);
    const to = PANEL_MODES.indexOf(next);
    prev = next;
    shown.set(0);
    if (reduceMotion()) {
      shift.set(0);
      pill.set(to);
      void fade(shown, 1);
      return;
    }
    const ms = duration("indicator");
    shift.set((to > from ? 1 : -1) * NUDGE);
    void slide(pill, to, ms);
    void slide(shift, 0, ms);
    void slide(shown, 1, ms);
  });
  return { pill, shown, shift };
}

/** The four panel tabs in one row, sharing the width they are given. */
export function TabBar(props: {
  mode: () => PanelMode;
  onSelect: (mode: PanelMode) => void;
  width: () => number;
  pill: AnimatedValue;
  focusable: () => boolean;
  tabRef?: (mode: PanelMode, ref: ViewRef | undefined) => void;
}) {
  const tab = () => Math.max(CONTROL, Math.floor(props.width() / PANEL_MODES.length));
  const named = () => tab() >= LABEL_MIN;
  return (
    <View testID="panel-tabs" role="tablist" style={{ position: "relative", flexDirection: "row", alignItems: "center", width: tab() * PANEL_MODES.length, height: CONTROL }}>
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
        return (
          <View
            ref={(r) => props.tabRef?.(mode, r)}
            testID={`panel-tab-${mode}`}
            role="tab"
            focusable={props.focusable()}
            accessibilityLabel={tabLabel(mode)}
            accessibilityState={{ selected: on() }}
            tooltip={
              named() ? undefined : (
                <View class="bg-card" style={{ borderWidth: 1, borderColor: hairline(), borderRadius: radius.control, paddingHorizontal: space(2), paddingVertical: space(1) }}>
                  <Text class="text-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                    {tabLabel(mode)}
                  </Text>
                </View>
              )
            }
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
          </View>
        );
      })}
    </View>
  );
}
