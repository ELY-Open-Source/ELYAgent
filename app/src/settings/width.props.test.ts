import { expect, test } from "nsh/test";
import { normalizeSidebar, SIDEBAR } from "./prefs";

test("I88 exhaustive: every whole and half width from -100 to 1000, as a number and as stored text, lands on itself rounded or on the nearer edge of 220 to 420; blanks and what is no finite number are ignored", () => {
  let cases = 0;
  for (let twice = -200; twice <= 2000; twice++) {
    const width = twice / 2;
    const whole = Math.floor(width + 0.5);
    const want = whole < 220 ? 220 : whole > 420 ? 420 : whole;
    expect([width, normalizeSidebar(width), normalizeSidebar(String(width))]).toEqual([width, want, want]);
    cases++;
  }
  expect(cases).toBe(2_201);
  expect([null, undefined, "", " ", "\n", "x", "3 0", "NaN", "Infinity", NaN, Infinity, -Infinity].map((raw) => normalizeSidebar(raw))).toEqual(Array(12).fill(null));
  expect([SIDEBAR.initial, SIDEBAR.min, SIDEBAR.max]).toEqual([280, 220, 420]);
});
