import { createAnimatedValue, effect, reduceMotion, untracked, View } from "nsh";
import { crossFade, duration, early, fade, glide, land, promptReveal, slide } from "./motion";
import { space } from "./tokens";

/** The row a highlight lights, by key, and that row's box in its column. */
export type Spot = { key: string; y: number; h: number };

const R = space(1);
/** The middle's unscaled height, divisible by common DPI fractions so pixel snapping never skews scaleY. */
const BASE = 100;
/** How far the leading edge reaches past its row before it settles back. */
const REACH = space(2);

/** A move to a row of another key: which way it goes, where its leading edge reaches first, REACH past the row, then where that edge and the trailing one settle. */
export function stretch(from: Spot, to: Spot) {
  const down = to.y > from.y;
  const lead = down ? to.y + to.h : to.y;
  return { down, reach: lead + (down ? REACH : -REACH), lead, tail: down ? to.y : to.y + to.h };
}

/** The selection's fill under a column of rows (A8): to a row of another key it stretches over the way, then settles; with its own row it slides; it fades in and out with the selection. Two caps and a middle that only translate and scale keep its corners at any length. */
export function Highlight(props: { target: () => Spot | null; testID?: string }) {
  const top = createAnimatedValue(0);
  const bottom = createAnimatedValue(0);
  const shown = createAnimatedValue(0);
  let at: Spot | null = null;
  /** Counts the target's changes, so a settle a later change overtook stays undone. */
  let moves = 0;
  /** Counts the fill's fades, so a cross-fade a later fade overtook stays undone; a row moving under it does not. */
  let fades = 0;

  const place = (spot: Spot) => {
    top.set(spot.y);
    bottom.set(spot.y + spot.h);
  };

  const flow = (from: Spot, to: Spot, id: number) => {
    const ms = duration("indicator");
    const first = Math.round(ms * 0.35);
    const way = stretch(from, to);
    const [lead, tail] = way.down ? [bottom, top] : [top, bottom];
    void glide(lead, way.reach, first).then(() => {
      if (id !== moves) return;
      void land(lead, way.lead);
      void glide(tail, way.tail, ms - first);
    });
  };

  effect(() => {
    const next = props.target();
    untracked(() => {
      const from = at;
      at = next;
      const id = ++moves;
      const still = reduceMotion();
      if (!next) {
        fades++;
        if (from) void (still ? fade(shown, 0) : early(shown, duration("indicator")));
      } else if (!from) {
        fades++;
        place(next);
        void (still ? fade(shown, 1) : promptReveal(shown, duration("indicator")));
      } else if (from.key !== next.key) {
        if (still) {
          const mine = ++fades;
          void crossFade(shown, () => mine === fades, () => place(at!));
        } else flow(from, next, id);
      } else if (from.y !== next.y || from.h !== next.h) {
        if (still) place(next);
        else {
          void slide(top, next.y, duration("sheet"));
          void slide(bottom, next.y + next.h, duration("sheet"));
        }
      }
    });
  });

  const part = { position: "absolute", left: 0, right: 0, top: 0 } as const;
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden={true}
      importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, opacity: shown, pointerEvents: "none" }}
    >
      <View class="bg-muted" style={{ ...part, height: 2 * R, borderRadius: R, translate: [0, top] }} />
      <View
        class="bg-muted"
        style={{ ...part, height: BASE, transformOrigin: "50% 0px", translate: [0, top.add(R)], scale: [1, bottom.sub(top).sub(2 * R).div(BASE)] }}
      />
      <View class="bg-muted" style={{ ...part, height: 2 * R, borderRadius: R, translate: [0, bottom.sub(2 * R)] }} />
      <View
        testID={props.testID ? `${props.testID}-rail` : undefined}
        class="bg-accent"
        style={{ position: "absolute", left: 0, top: 0, width: 2, height: BASE, transformOrigin: "50% 0px", translate: [0, top.add(2)], scale: [1, bottom.sub(top).sub(4).div(BASE)] }}
      />
    </View>
  );
}
