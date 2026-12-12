import { expect, test } from "nsh/test";
import { FAB_RADIUS, FAB_SIZE, nextPanelSize, PANEL_MARGIN, panelGeometry } from "./model";

test("panelGeometry returns circular FAB when closed and compact or ~half-flow dimensions when open", () => {
  const area = { width: 920, height: 640 };
  expect(panelGeometry(area, false, "compact", 6)).toEqual({ width: FAB_SIZE, height: FAB_SIZE, radius: FAB_RADIUS });
  expect(panelGeometry(area, false, "expanded", 6)).toEqual({ width: FAB_SIZE, height: FAB_SIZE, radius: FAB_RADIUS });

  const compact = panelGeometry(area, true, "compact", 6);
  expect(compact).toEqual({ width: 360, height: 358, radius: 6 });

  const expanded = panelGeometry(area, true, "expanded", 6);
  expect(expanded.width).toBe(460);
  expect(expanded.height).toBe(538);
  expect(expanded.radius).toBe(6);
});

test("panelGeometry keeps expanded near half flow width and strictly wider than compact even on the narrowest desktop window", () => {
  const minDesktopFlow = { width: 440, height: 400 };
  const compact = panelGeometry(minDesktopFlow, true, "compact", 6);
  const expanded = panelGeometry(minDesktopFlow, true, "expanded", 6);
  expect(expanded.width).toBe(220);
  expect(compact.width).toBeLessThan(expanded.width);
  expect(compact.height).toBeLessThan(expanded.height);

  const narrow = { width: 320, height: 300 };
  const maxW = narrow.width - PANEL_MARGIN * 2;
  const maxH = narrow.height - PANEL_MARGIN * 2;
  const nc = panelGeometry(narrow, true, "compact", 6);
  const ne = panelGeometry(narrow, true, "expanded", 6);
  expect(nc.width).toBeLessThanOrEqual(maxW);
  expect(nc.height).toBeLessThanOrEqual(maxH);
  expect(ne.width).toBeLessThanOrEqual(maxW);
  expect(ne.height).toBeLessThanOrEqual(maxH);
  expect(ne.width).toBeGreaterThan(nc.width);
  expect(ne.height).toBeGreaterThan(nc.height);
});

test("nextPanelSize toggles between compact and expanded", () => {
  expect(nextPanelSize("compact")).toBe("expanded");
  expect(nextPanelSize("expanded")).toBe("compact");
});
