import { expect, test } from "nsh/test";
import { DOCK, dockMax, dockOver, dockWidth, drawerDetent, drawerGeometry } from "./model";

test("the dock keeps its width between its narrowest and half the row, and a narrow row still gets the narrowest", () => {
  expect([dockMax(920), dockMax(1600), dockMax(700), dockMax(400)]).toEqual([460, 800, 300, DOCK.min]);
  expect([dockWidth(DOCK.initial, 920), dockWidth(900, 920), dockWidth(100, 920), dockWidth(333.6, 920)]).toEqual([360, 460, 240, 334]);
  // Beside the dock the thread keeps 400; a row under 640 (the 720 window leaves 440) takes the dock over the thread at 240.
  expect([dockOver(640), dockOver(639), dockOver(440)]).toEqual([false, true, true]);
  expect([dockWidth(DOCK.initial, 640), dockWidth(DOCK.initial, 440)]).toEqual([240, 240]);
});

test("drawerGeometry clears top safe area and closes past bottom safe area across phone viewports", () => {
  const iphone = drawerGeometry(844, 59, 34);
  expect(iphone.expandedHeight).toBeLessThanOrEqual(844 - 59 - 24);
  expect(iphone.halfHeight).toBeLessThan(iphone.expandedHeight);
  expect(iphone.halfY).toBe(iphone.expandedHeight - iphone.halfHeight);
  expect(iphone.closedY).toBe(iphone.expandedHeight + 34);

  const shortPhone = drawerGeometry(640, 44, 20);
  expect(shortPhone.expandedHeight).toBeLessThanOrEqual(640 - 44 - 24);
  expect(shortPhone.halfHeight).toBeGreaterThanOrEqual(200);
  expect(shortPhone.closedY).toBe(shortPhone.expandedHeight + 20);

  // Landscape 844x390 with 220 pt keyboard leaves 170 pt: drawer must never exceed available height.
  const landscapeKb = drawerGeometry(170, 0, 0);
  expect(landscapeKb.expandedHeight).toBeLessThanOrEqual(170);
  expect(landscapeKb.halfHeight).toBeLessThanOrEqual(landscapeKb.expandedHeight);
  expect(landscapeKb.halfY).toBe(landscapeKb.expandedHeight - landscapeKb.halfHeight);
  expect(170 - landscapeKb.expandedHeight).toBeGreaterThanOrEqual(0);
});

test("drawerDetent projects release velocity 0.2 s ahead to land on expanded, half, or closed", () => {
  const g = drawerGeometry(844, 59, 34);
  // Slow short drag downward from half returns to half.
  expect(drawerDetent(g.halfY + 40, 20, g.halfY, g.closedY)).toBe("half");
  // Fast flick downward from half closes even when displaced only 30 pt.
  expect(drawerDetent(g.halfY + 30, 1500, g.halfY, g.closedY)).toBe("closed");
  // Fast flick upward from half expands even when displaced only 20 pt.
  expect(drawerDetent(g.halfY - 20, -1400, g.halfY, g.closedY)).toBe("expanded");
  // Dragging near top slowly lands on expanded.
  expect(drawerDetent(20, 0, g.halfY, g.closedY)).toBe("expanded");
  // Dragging most of the way down slowly lands on closed.
  expect(drawerDetent(g.closedY - 60, 0, g.halfY, g.closedY)).toBe("closed");
});
