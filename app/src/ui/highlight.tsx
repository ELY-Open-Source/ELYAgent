import { createAnimatedValue, effect, reduceMotion, signal, untracked, View, type AnimatedValue } from "nsh";
import { crossFade, duration, fade, slide } from "./motion";
import { space } from "./tokens";

/** The row a highlight lights, by key, and that row's box in its column. */
export type Spot = { key: string; y: number; h: number };

const R = space(1);
/** The middle's unscaled height, divisible by common DPI fractions so pixel snapping never skews scaleY. */
const BASE = 100;

/** Slides both edges to `to` on one curve and time, so a fill between rows of one height keeps that height all the way. */
export function follow(top: AnimatedValue, bottom: AnimatedValue, to: Spot) {
  void slide(top, to.y, duration("indicator"));
  void slide(bottom, to.y + to.h, duration("indicator"));
}

/** The selection's fill under a column of rows (A54): it slides to the next row of its column without stretching and fades in and out with the selection. Two caps and a middle that only translate and scale keep its corners at any length; a column with no height draws none (B572). */
export function Highlight(props: { target: () => Spot | null; testID?: string }) {
  const top = createAnimatedValue(0);
  const bottom = createAnimatedValue(0);
  const shown = createAnimatedValue(0);
  const room = signal(0);
  let at: Spot | null = null;
  /** Counts the fill's fades, so a cross-fade a later fade overtook stays undone; a row moving under it does not. */
  let fades = 0;

  const place = (spot: Spot) => {
    top.set(spot.y);
    bottom.set(spot.y + spot.h);
  };

  effect(() => {
    const next = props.target();
    untracked(() => {
      const from = at;
      at = next;
      const still = reduceMotion();
      if (!next) {
        fades++;
        if (from) void (still ? fade(shown, 0) : slide(shown, 0, duration("indicator")));
      } else if (!from) {
        fades++;
        place(next);
        void (still ? fade(shown, 1) : slide(shown, 1, duration("indicator")));
      } else if (from.key !== next.key) {
        if (still) {
          const mine = ++fades;
          void crossFade(shown, () => mine === fades, () => place(at!));
        } else follow(top, bottom, next);
      } else if (from.y !== next.y || from.h !== next.h) {
        if (still) place(next);
        else follow(top, bottom, next);
      }
    });
  });

  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden={true}
      importantForAccessibility="no-hide-descendants"
      onLayout={(e) => room.set(e.bounds.size.height)}
      style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, opacity: shown, pointerEvents: "none" }}
    >
      {room() > 0 ? <Fill top={top} bottom={bottom} testID={props.testID} /> : null}
    </View>
  );
}

/** The fill's caps, middle and accent rail between `top` and `bottom`. */
function Fill(props: { top: AnimatedValue; bottom: AnimatedValue; testID?: string }) {
  const { top, bottom } = props;
  const part = { position: "absolute", left: 0, right: 0, top: 0 } as const;
  return (
    <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }}>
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
