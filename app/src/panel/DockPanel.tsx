import { cleanup, createAnimatedValue, effect, keymap, signal, View, type JSX, type PanEvent } from "nsh";
import { t } from "nsh/i18n";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { duration, NUDGE, rise, tactile } from "../ui/motion";
import { space } from "../ui/tokens";
import { DOCK, type PanelMode } from "./model";
import { panelTabs, TabBar } from "./Tabs";

export type DockPanelProps = {
  mode: () => PanelMode;
  onMode: (mode: PanelMode) => void;
  /** The session has Workers, or one's thread is open: only then is there a Workers tab. */
  hasWorkers?: () => boolean;
  /** The width now, already kept between `DOCK.min` and `max`. */
  width: () => number;
  max: () => number;
  /** A wanted width from a drag or a key; the owner keeps it in range. */
  onWidth: (want: number) => void;
  body: (mode: PanelMode) => JSX.Element | null;
  /** Escape closes the dock as the newest open layer, from a text field too. */
  onClose: () => void;
};

const PAD = space(3);
const GRIP = space(2);

/** The right column beside the thread: its tabs over their body, its width dragged at its left edge or stepped with the arrow keys; it fades in from a nudge when it opens (A54). */
export function DockPanel(props: DockPanelProps) {
  escapeLayer({ close: props.onClose, text: true });
  const tabs = panelTabs(props);
  const shown = createAnimatedValue(0);
  const offset = createAnimatedValue(NUDGE);
  void rise(shown, offset, duration("sheet"));

  const drag = createAnimatedValue(0);
  const dragging = signal(false);
  /** The guide follows the pointer only as far as the width may go: a drag left widens the dock. */
  const guide = () => {
    const lo = props.width() - props.max();
    const hi = props.width() - DOCK.min;
    return hi > lo ? drag.interpolate({ inputRange: [lo, hi], outputRange: [lo, hi], extrapolate: "clamp" }) : 0;
  };
  const onEnd = (e: PanEvent) => {
    dragging.set(false);
    drag.set(0);
    if (!e.cancelled) props.onWidth(props.width() - e.translation.x);
  };
  const focused = signal(false);
  effect(() => {
    if (!focused()) return;
    cleanup(keymap.bind({ left: () => props.onWidth(props.width() + DOCK.step), right: () => props.onWidth(props.width() - DOCK.step) }));
  });

  return (
    <View
      testID="dock-panel"
      style={{ width: props.width(), borderLeftWidth: 1, borderLeftColor: hairline(), position: "relative", opacity: shown, translate: [offset, 0] }}
    >
      <View testID="panel-header" style={{ paddingHorizontal: PAD, paddingVertical: space(2), borderBottomWidth: 1, borderBottomColor: hairline() }}>
        <TabBar modes={tabs.modes} mode={tabs.mode} onSelect={props.onMode} width={() => props.width() - 1 - PAD * 2} pill={tabs.pill} focusable={() => true} />
      </View>
      <View testID="panel-body" class="flex-1" style={{ minHeight: 0, padding: PAD, opacity: tabs.shown, translate: [tabs.shift, 0] }}>
        {props.body(tabs.mode())}
      </View>
      <View
        testID="panel-resize"
        role="adjustable"
        focusable
        accessibilityLabel={t("panel.resize")}
        accessibilityValue={{ min: DOCK.min, max: props.max(), now: props.width() }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(e) => props.onWidth(props.width() + (e.actionName === "increment" ? DOCK.step : -DOCK.step))}
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        pan={{ x: drag }}
        panActivation={{ activeOffsetX: 2 }}
        onPanStart={() => dragging.set(true)}
        onPanEnd={onEnd}
        hoverStyle={{ backgroundColor: rowHover() }}
        focusVisibleStyle={{ backgroundColor: rowFocus() }}
        style={{ position: "absolute", top: 0, bottom: 0, left: -GRIP / 2 - 1, width: GRIP, zIndex: 2, cursor: "col-resize", ...tactile("background-color") }}
      >
        <View
          testID="panel-resize-guide"
          class="bg-accent"
          style={{ position: "absolute", top: 0, bottom: 0, left: GRIP / 2 - 1, width: 2, opacity: dragging() ? 1 : 0, translate: [guide(), 0] }}
        />
      </View>
    </View>
  );
}
