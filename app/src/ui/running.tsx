import { Animated, cleanup, createAnimatedValue, effect, reduceMotion, View, type JSX } from "nsh";

/** One cycle of the running pulse, in ms. */
const CYCLE = 1600;
const DOT = 6;

/** A value looping through `frames` while its owner is mounted, resting on the last frame under reduced motion. */
function pulse(frames: number[]) {
  const value = createAnimatedValue(frames[frames.length - 1]);
  effect(() => {
    if (reduceMotion()) {
      value.set(frames[frames.length - 1]);
      return;
    }
    const run = Animated.keyframes(value, { keyframes: frames, duration: CYCLE, iterations: "infinite", easing: "easeInOut" });
    void run.start();
    cleanup(() => run.stop());
  });
  return value;
}

/** What is running now: its content glows slowly between dim and full (A54), instead of a spinner. */
export function Shimmer(props: { children: JSX.Element; testID?: string }) {
  const glow = pulse([0.45, 1, 0.45]);
  return (
    <View testID={props.testID} style={{ flex: 1, minWidth: 0, opacity: glow }}>
      {props.children}
    </View>
  );
}

/** A dot that breathes while a session runs (A54), instead of a spinner; its row names the state. */
export function Breath(props: { testID?: string }) {
  const level = pulse([1, 0.35, 1]);
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden={true}
      importantForAccessibility="no-hide-descendants"
      class="bg-accent"
      style={{ width: DOT, height: DOT, borderRadius: DOT / 2, opacity: level }}
    />
  );
}
