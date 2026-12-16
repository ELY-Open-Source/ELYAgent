import { expect, test } from "nsh/test";
import * as kit from "./kit";

test("acceptance 23: app kit exposes <= 20 components (exact 13: 7 from ely/ui + 6 from nsh)", () => {
  const names = Object.keys(kit).sort();
  expect(names).toEqual(["Button", "Canvas", "Dialog", "DiffViewer", "Icon", "IconButton", "Image", "Input", "List", "Slider", "Spinner", "StatusDot", "TextView"]);
  expect(names.length).toBeLessThanOrEqual(20);
});
