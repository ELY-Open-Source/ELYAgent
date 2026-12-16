import { type AnimatedValue } from "nsh";
import { expect, test } from "nsh/test";
import { follow } from "./highlight";
import { duration } from "./motion";

function recorder() {
  const calls: { to: number; options: Record<string, unknown> }[] = [];
  const value = {
    timing: (to: number, options: Record<string, unknown>) => {
      calls.push({ to, options });
      return Promise.resolve({ finished: true });
    },
  } as unknown as AnimatedValue;
  return { value, calls };
}

test("a move to another row slides both edges together on one curve, so the fill keeps its height (no stretch)", () => {
  const top = recorder();
  const bottom = recorder();
  follow(top.value, bottom.value, { key: "b", y: 56, h: 28 });
  const timing = { duration: duration("indicator"), easing: [0.2, 0, 0, 1] };
  expect(top.calls).toEqual([{ to: 56, options: timing }]);
  expect(bottom.calls).toEqual([{ to: 84, options: timing }]);
});
