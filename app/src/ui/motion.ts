import { inputModality, platform, reduceMotion, type AnimatedValue } from "nsh";

/** Ely's own motion (A7); the component library keeps its 480 ms tokens. */
const EASE: [number, number, number, number] = [0.32, 0.72, 0, 1];
/** Morph landing curve (A7): fast start with a single ~4% liquid bounce inside the exact duration. */
const BOUNCE: [number, number, number, number] = [0.32, 0.72, 0.2, 1.22];
const PHONE = { screen: 560, sheet: 420, indicator: 420 } as const;
const FADE = 150;
/** Gesture releases and liquid landings: overshoots once, so a landing bounces. */
const SPRING = { stiffness: 380, damping: 22, mass: 1 } as const;
/** How far ahead a release velocity carries, in seconds, when picking the nearer end. */
const PROJECT = 0.2;

export function duration(kind: keyof typeof PHONE): number {
  if (!platform.desktop) return PHONE[kind];
  return Math.round(PHONE[kind] * (inputModality() === "keyboard" ? 1 / 2 : 2 / 3));
}

export const curve = (ms: number) => ({ type: "bezier", bezier: EASE, duration: ms }) as const;
export const bounce = (ms: number) => ({ type: "bezier", bezier: BOUNCE, duration: ms }) as const;
/** Moves within a screen (rows making room) ease in and out, frames and values on the same curve. */
const SHIFT: [number, number, number, number] = [0.42, 0, 0.58, 1];
export const shift = (ms: number) => ({ type: "bezier", bezier: SHIFT, duration: ms }) as const;
export const slide = (value: AnimatedValue, to: number, ms: number) => value.timing(to, { duration: ms, easing: SHIFT });
/** Reduced motion's short fade, in or out. */
export const fade = (opacity: AnimatedValue, to: number) => opacity.timing(to, { duration: FADE });
export const EASE_CSS = `cubic-bezier(${EASE[0]}, ${EASE[1]}, ${EASE[2]}, ${EASE[3]})` as const;
export const BOUNCE_CSS = `cubic-bezier(${BOUNCE[0]}, ${BOUNCE[1]}, ${BOUNCE[2]}, ${BOUNCE[3]})` as const;

/** GPU-native transition for hover, focus, and press micro-interactions; collapses to instant under reduced motion. */
export const tactile = (properties: string, ms = 120) =>
  ({
    transitionProperty: reduceMotion() ? "none" : properties,
    transitionDuration: reduceMotion() ? 0 : ms,
    transitionTimingFunction: EASE_CSS,
  }) as const;

/** Tactile key depression on press: 4% micro-scale + ink dim in normal motion, opacity-only under reduced motion. */
export const press = () => (reduceMotion() ? ({ opacity: 0.8 } as const) : ({ opacity: 0.88, scale: 0.96 } as const));

/** Moves a value along the A7 curve: text that changes size scales with its box. */
export const glide = (value: AnimatedValue, to: number, ms: number) => value.timing(to, { duration: ms, easing: EASE });

/** Reduced motion: fades out, makes the change, fades back in, 150 ms in all; the change is dropped once `current()` is false. */
export async function crossFade(opacity: AnimatedValue, current: () => boolean, change: () => void): Promise<void> {
  await opacity.timing(0, { duration: FADE / 2 });
  if (!current()) return;
  change();
  await opacity.timing(1, { duration: FADE / 2 });
}

/** Content only the end state has: shows over the second half of a move of `ms`. */
export const late = (opacity: AnimatedValue, ms: number) => opacity.timing(1, { delay: ms / 2, duration: ms / 2, easing: "easeOut" });

/** Immediate zero-delay reveal for expanded menus and details: fades in smoothly over the first half of `ms` without a blank-box stall. */
export const promptReveal = (opacity: AnimatedValue, ms: number) => opacity.timing(1, { duration: Math.round(ms * 0.5), easing: "easeOut" });

/** Content only the start state has: gone within the first 30% of a move of `ms`. */
export const early = (opacity: AnimatedValue, ms: number) => opacity.timing(0, { duration: ms * 0.3, easing: "easeIn" });

/** The end a drag released at `at` goes to: the one nearer to where its release velocity carries it. */
export function nearer(at: number, velocity: number, ends: readonly [number, number]): number {
  const ahead = at + velocity * PROJECT;
  return Math.abs(ahead - ends[0]) <= Math.abs(ahead - ends[1]) ? ends[0] : ends[1];
}

/** Sends a released value to `end` on the release spring, keeping `velocity`. */
export const land = (value: AnimatedValue, end: number, velocity = 0) => value.spring(end, { ...SPRING, velocity });
