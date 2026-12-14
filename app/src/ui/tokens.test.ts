import { platform } from "nsh";
import { expect, test } from "nsh/test";
import { color, icon, radius, type } from "./tokens";

test("the phone keeps its type and icon box (T52 shrinks only the desktop)", () => {
  expect(platform.desktop).toBe(false);
  expect(type.title).toEqual({ size: 18, weight: 600, line: 28 });
  expect(type.titleStrong).toEqual({ size: 18, weight: 700, line: 28 });
  expect(type.body).toEqual({ size: 16, weight: 400, line: 24 });
  expect(type.bodyStrong).toEqual({ size: 16, weight: 500, line: 24 });
  expect(type.small).toEqual({ size: 14, weight: 400, line: 20 });
  expect(type.smallStrong).toEqual({ size: 14, weight: 500, line: 20 });
  expect(icon.box).toBe(24);
});

test("accent maps to the theme's true accent token and Orthographic radii stay machined (T62)", () => {
  expect(color.accent).toBe("accent");
  expect(radius).toEqual({ key: 2, control: 4, panel: 6 });
});
