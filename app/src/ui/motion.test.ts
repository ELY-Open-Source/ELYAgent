import { type AnimatedValue } from "nsh";
import { expect, test } from "nsh/test";
import { crossFade, EASE_CSS, promptReveal, tactile } from "./motion";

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

test("promptReveal starts immediately with zero delay over half the sheet duration and tactile uses the A7 curve", () => {
  const calls: { to: number; options: Record<string, unknown> }[] = [];
  const value = {
    timing: (to: number, options: Record<string, unknown>) => {
      calls.push({ to, options });
      return Promise.resolve({ finished: true });
    },
  } as unknown as AnimatedValue;
  void promptReveal(value, 280);
  expect(calls).toEqual([{ to: 1, options: { duration: 140, easing: "easeOut" } }]);
  expect(tactile("background-color, opacity")).toEqual({
    transitionProperty: "background-color, opacity",
    transitionDuration: 120,
    transitionTimingFunction: EASE_CSS,
  });
});
