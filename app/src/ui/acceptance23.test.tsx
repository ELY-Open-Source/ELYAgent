import { expect, test } from "nsh/test";
import * as kit from "./kit";

test("acceptance 23: app kit exposes <= 20 components (exact 11: 7 from ely/ui + 4 from nsh)", () => {
  const names = Object.keys(kit).sort();
  expect(names).toEqual(["Button", "Dialog", "DiffViewer", "Icon", "IconButton", "Input", "List", "Slider", "Spinner", "StatusDot", "TextView"]);
  expect(names.length).toBeLessThanOrEqual(20);
});
