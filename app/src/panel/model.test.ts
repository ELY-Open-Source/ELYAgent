import { expect, test } from "nsh/test";
import { drawerDetent, drawerGeometry, FAB_RADIUS, FAB_SIZE, nextPanelSize, PANEL_MARGIN, panelGeometry } from "./model";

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
  // Half of 320 (160) is under the narrowest panel (166), so both sizes take that width and the expanded one is taller.
  expect([nc.width, ne.width]).toEqual([166, 166]);
  expect(ne.height).toBeGreaterThan(nc.height);
});

/** The phone's floor (unit tests run with the phone's tokens): border 2, padding 12 each side, two 32 tabs and the 76 of header buttons wide; border 2, padding, header 32, gap 16 and the Files bar 32, gap 12 and a 40 row high. */
const FLOOR_WIDTH = 2 + 12 * 2 + 32 * 2 + 76;
const floorHeight = (width: number) => 2 + (width < 260 ? 12 : 20) * 2 + 32 + 16 + 32 + 12 + 40;

test("an open panel never falls below the floor its header and either body need, and never past the room the flow has", () => {
  expect([FLOOR_WIDTH, floorHeight(166), floorHeight(260)]).toEqual([166, 158, 174]);
  for (const width of [160, 206, 240, 320, 390, 440, 600, 920, 1200]) {
    for (const height of [100, 186, 214, 240, 300, 480, 640, 844]) {
      const roomW = Math.max(FAB_SIZE, width - PANEL_MARGIN * 2);
      const roomH = Math.max(FAB_SIZE, height - PANEL_MARGIN * 2);
      const compact = panelGeometry({ width, height }, true, "compact", 6);
      const expanded = panelGeometry({ width, height }, true, "expanded", 6);
      for (const box of [compact, expanded]) {
        expect([box.width <= roomW, box.height <= roomH]).toEqual([true, true]);
        expect(box.width).toBe(Math.max(box.width, Math.min(roomW, FLOOR_WIDTH)));
        expect(box.height).toBe(Math.max(box.height, Math.min(roomH, floorHeight(box.width))));
      }
      expect([expanded.width >= compact.width, expanded.height >= compact.height]).toEqual([true, true]);
    }
  }
  // The reviewer's flow: 186 high leaves 146 of room, under the phone's 174 floor, so the panel takes all of it.
  expect(panelGeometry({ width: 920, height: 186 }, true, "compact", 6).height).toBe(146);
  expect(panelGeometry({ width: 390, height: 240 }, true, "compact", 6)).toEqual({ width: 166, height: 158, radius: 6 });
});

test("nextPanelSize toggles between compact and expanded", () => {
  expect(nextPanelSize("compact")).toBe("expanded");
  expect(nextPanelSize("expanded")).toBe("compact");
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
