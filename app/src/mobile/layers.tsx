import { View, type AnimatedValue } from "nsh";

/** Lies over the whole of its parent. */
export const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

/** A value that goes from `from` to `to` as a layer dragged by `x` crosses the screen. */
export const across = (x: AnimatedValue, width: number, from: number, to: number) =>
  x.interpolate({ inputRange: [0, Math.max(1, width)], outputRange: [from, to], extrapolate: "clamp" });

/** A layer's opaque ground, under its content. */
export function Ground() {
  return <View testID="ground" accessibilityElementsHidden={true} importantForAccessibility="no-hide-descendants" class="bg-background" style={{ ...FILL, pointerEvents: "none" }} />;
}

/** Dims what a layer dragged back by `x` uncovers, less the further it goes, and keeps presses off it. */
export function Scrim(props: { x: AnimatedValue; width: () => number; zIndex: number }) {
  return <View accessibilityElementsHidden={true} importantForAccessibility="no-hide-descendants" class="bg-foreground" style={{ ...FILL, zIndex: props.zIndex, opacity: across(props.x, props.width(), 0.16, 0) }} />;
}
