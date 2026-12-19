import { platform, reduceMotion, type AnimatedValue } from "nsh";

/** Ely's own motion (A54): opacity, moves of at most NUDGE and scale from SETTLE, on one curve without overshoot; the component library keeps its own tokens. */
export const EASE: [number, number, number, number] = [0.2, 0, 0, 1];
const PHONE = { screen: 280, sheet: 240, indicator: 200 } as const;
const DESKTOP = { screen: 200, sheet: 160, indicator: 120 } as const;
/** Reduced motion's fade, in milliseconds; a cross-fade spends half of it on each side. */
export const FADE = 120;
/** How far ahead a release velocity carries, in seconds, when picking the nearer end. */
const PROJECT = 0.2;
/** The farthest a state change moves its content, in points. */
export const NUDGE = 8;
/** The scale content enters from and leaves to. */
export const SETTLE = 0.98;

export function duration(kind: keyof typeof PHONE): number {
  return platform.desktop ? DESKTOP[kind] : PHONE[kind];
}

export const slide = (value: AnimatedValue, to: number, ms: number) => value.timing(to, { duration: ms, easing: EASE });
/** Reduced motion's short fade, in or out. */
export const fade = (opacity: AnimatedValue, to: number) => opacity.timing(to, { duration: FADE });
export const EASE_CSS = `cubic-bezier(${EASE[0]}, ${EASE[1]}, ${EASE[2]}, ${EASE[3]})` as const;

/** GPU-native transition for hover, focus, and press micro-interactions; collapses to instant under reduced motion. */
export const tactile = (properties: string, ms = 120) =>
  ({
    transitionProperty: reduceMotion() ? "none" : properties,
    transitionDuration: reduceMotion() ? 0 : ms,
    transitionTimingFunction: EASE_CSS,
  }) as const;

/** Press feedback: a 2% settle and an ink dim, opacity only under reduced motion. */
export const press = () => (reduceMotion() ? ({ opacity: 0.8 } as const) : ({ opacity: 0.88, scale: SETTLE } as const));

/** Reduced motion: fades out, makes the change, fades back in; the change is dropped once `current()` is false. */
export async function crossFade(opacity: AnimatedValue, current: () => boolean, change: () => void): Promise<void> {
  await opacity.timing(0, { duration: FADE / 2 });
  if (!current()) return;
  change();
  await opacity.timing(1, { duration: FADE / 2 });
}

/** Brings `shown` to 1 and `offset` (a NUDGE away) to 0 together: the one way content enters a screen. */
export const rise = (shown: AnimatedValue, offset: AnimatedValue, ms: number) => {
  if (reduceMotion()) {
    offset.set(0);
    return fade(shown, 1);
  }
  void slide(offset, 0, ms);
  return slide(shown, 1, ms);
};

/** The end a drag released at `at` goes to: the one nearer to where its release velocity carries it. */
export function nearer(at: number, velocity: number, ends: readonly [number, number]): number {
  const ahead = at + velocity * PROJECT;
  return Math.abs(ahead - ends[0]) <= Math.abs(ahead - ends[1]) ? ends[0] : ends[1];
}

/** Sends a released drag to `end` on the curve, which never passes its end. */
export const land = (value: AnimatedValue, end: number) => slide(value, end, duration("sheet"));

/** The nudge that goes with a fade: `from` (at most NUDGE, else it throws) away while hidden, in place once shown, so what fades in also settles in. */
export const nudge = (shown: AnimatedValue, from = NUDGE / 2) => {
  if (!(Math.abs(from) <= NUDGE)) throw new Error(`nudge: ${from} is farther than NUDGE (${NUDGE})`);
  return shown.interpolate({ inputRange: [0, 1], outputRange: [from, 0] });
};
