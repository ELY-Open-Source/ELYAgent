import { cleanup, createAnimatedValue, effect, keymap, signal, View, type PanEvent } from "nsh";
import { rowFocus, rowHover } from "../settings/controls";
import { tactile } from "../ui/motion";
import { space } from "../ui/tokens";

const GRIP = space(2);

/** The handle on a column's `edge` that sets its width: dragged, or stepped with the arrow keys; the owner keeps the width it is handed in range. */
export function Grip(props: { testID: string; label: string; edge: "left" | "right"; width: () => number; min: number; max: () => number; step: number; onWidth: (want: number) => void; onReset?: () => void }) {
  const drag = createAnimatedValue(0);
  const dragging = signal(false);
  const focused = signal(false);
  /** A drag right widens a column held at its right edge and narrows one held at its left. */
  const way = props.edge === "right" ? 1 : -1;
  const by = (px: number) => props.onWidth(props.width() + px);
  /** The guide follows the pointer only as far as the width may go. */
  const guide = () => {
    const ends = [way * (props.min - props.width()), way * (props.max() - props.width())].sort((a, b) => a - b);
    return ends[1] > ends[0] ? drag.interpolate({ inputRange: ends, outputRange: ends, extrapolate: "clamp" }) : 0;
  };
  const onEnd = (e: PanEvent) => {
    dragging.set(false);
    drag.set(0);
    if (!e.cancelled) by(way * e.translation.x);
  };
  effect(() => {
    if (focused()) cleanup(keymap.bind({ left: () => by(-way * props.step), right: () => by(way * props.step) }));
  });
  return (
    <View
      testID={props.testID}
      role="adjustable"
      focusable
      accessibilityLabel={props.label}
      accessibilityValue={{ min: props.min, max: props.max(), now: props.width() }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => by(e.actionName === "increment" ? props.step : -props.step)}
      onFocus={() => focused.set(true)}
      onBlur={() => focused.set(false)}
      onPress={props.onReset ? (e) => e.clickCount === 2 && props.onReset!() : undefined}
      pan={{ x: drag }}
      panActivation={{ activeOffsetX: 2 }}
      onPanStart={() => dragging.set(true)}
      onPanEnd={onEnd}
      hoverStyle={{ backgroundColor: rowHover() }}
      focusVisibleStyle={{ backgroundColor: rowFocus() }}
      style={{ position: "absolute", top: 0, bottom: 0, [props.edge]: -GRIP / 2 - 1, width: GRIP, zIndex: 2, cursor: "col-resize", ...tactile("background-color") }}
    >
      <View
        testID={`${props.testID}-guide`}
        class="bg-accent"
        style={{ position: "absolute", top: 0, bottom: 0, left: GRIP / 2 - 1, width: 2, opacity: dragging() ? 1 : 0, translate: [guide(), 0] }}
      />
    </View>
  );
}
