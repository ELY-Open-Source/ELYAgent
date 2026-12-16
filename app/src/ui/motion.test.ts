import { platform, type AnimatedValue } from "nsh";
import { expect, test } from "nsh/test";
import { crossFade, duration, EASE_CSS, land, NUDGE, nudge, rise, tactile } from "./motion";

/** An opacity whose fades end when the test says so. */
function opacity() {
  const fades: { to: number; end: (r: { finished: boolean }) => void }[] = [];
  const value = { timing: (to: number) => new Promise((end) => fades.push({ to, end })) } as unknown as AnimatedValue;
  return { value, fades };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

test("a newer cross-fade drops the change of one whose fade-out ended just before it", async () => {
  const { value, fades } = opacity();
  let latest = 1;
  const changes: string[] = [];
  void crossFade(value, () => latest === 1, () => changes.push("old"));
  fades[0].end({ finished: true });
  latest = 2;
  void crossFade(value, () => latest === 2, () => changes.push("new"));
  await settle();
  expect(changes).toEqual([]);
  expect(fades.map((f) => f.to)).toEqual([0, 0]);
  fades[1].end({ finished: true });
  await settle();
  expect(changes).toEqual(["new"]);
  expect(fades.map((f) => f.to)).toEqual([0, 0, 1]);
});

test("a cross-fade taken over during its fade-out makes no change and no fade-in", async () => {
  const { value, fades } = opacity();
  let latest = 1;
  const changes: string[] = [];
  void crossFade(value, () => latest === 1, () => changes.push("old"));
  latest = 2;
  fades[0].end({ finished: false });
  await settle();
  expect(changes).toEqual([]);
  expect(fades.length).toBe(1);
});

/** A value that records its timings and ends them at once. */
function recorder() {
  const calls: { to: number; options: Record<string, unknown> }[] = [];
  const value = {
    timing: (to: number, options: Record<string, unknown>) => {
      calls.push({ to, options });
      return Promise.resolve({ finished: true });
    },
    set: (to: number) => calls.push({ to, options: { set: true } }),
    interpolate: (config: unknown) => config,
  } as unknown as AnimatedValue;
  return { value, calls };
}

test("A54 motion runs on (.2,0,0,1) within the platform's range: a released drag lands on the curve, not a spring, and tactile shares it", () => {
  const [low, high] = platform.desktop ? [120, 200] : [200, 280];
  for (const kind of ["screen", "sheet", "indicator"] as const) {
    expect(duration(kind) >= low && duration(kind) <= high).toBe(true);
  }
  const { value, calls } = recorder();
  void land(value, 0);
  expect(calls).toEqual([{ to: 0, options: { duration: duration("sheet"), easing: [0.2, 0, 0, 1] } }]);
  expect(EASE_CSS).toBe("cubic-bezier(0.2, 0, 0, 1)");
  expect(tactile("background-color, opacity")).toEqual({
    transitionProperty: "background-color, opacity",
    transitionDuration: 120,
    transitionTimingFunction: EASE_CSS,
  });
});

test("rise fades in and settles a nudge of at most 8 together; nudge maps a fade to its offset", () => {
  const shown = recorder();
  const offset = recorder();
  void rise(shown.value, offset.value, 200);
  expect(shown.calls).toEqual([{ to: 1, options: { duration: 200, easing: [0.2, 0, 0, 1] } }]);
  expect(offset.calls).toEqual([{ to: 0, options: { duration: 200, easing: [0.2, 0, 0, 1] } }]);
  expect(NUDGE).toBe(8);
  expect(nudge(shown.value) as unknown).toEqual({ inputRange: [0, 1], outputRange: [4, 0] });
});
