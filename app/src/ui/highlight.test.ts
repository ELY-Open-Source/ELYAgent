import { expect, test } from "nsh/test";
import { stretch } from "./highlight";

test("a move to another row reaches 8 past it on the side it travels to, then settles on it", () => {
  const a = { key: "a", y: 28, h: 28 };
  const b = { key: "b", y: 56, h: 28 };
  expect(stretch(a, b)).toEqual({ down: true, reach: 92, lead: 84, tail: 56 });
  expect(stretch(b, a)).toEqual({ down: false, reach: 20, lead: 28, tail: 56 });
});
