import { expect, test } from "nsh/test";
import * as kit from "./kit";

test("acceptance 23: app kit exposes <= 20 components (exact 17: 8 from ely/ui + 9 from nsh)", () => {
  const names = Object.keys(kit).sort();
  expect(names).toEqual(["Canvas", "ContextMenu", "Countdown", "Dialog", "DiffViewer", "Icon", "IconButton", "Image", "Input", "List", "MenuItem", "PlainDialog", "Slider", "Spinner", "StatusDot", "TextView", "WeekView"]);
  expect(names.length).toBeLessThanOrEqual(20);
});
