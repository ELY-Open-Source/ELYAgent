import { platform } from "nsh";
import { icon, lines, space, type } from "../ui/tokens";

export type PanelMode = "followup" | "files";
export type PanelSize = "compact" | "expanded";

export const PANEL_MARGIN = platform.desktop ? space(4) : space(5);
export const FAB_SIZE = platform.desktop ? space(10) : space(12);
export const FAB_RADIUS = FAB_SIZE / 2;
/** The shell's border; the collapsed button and the open content fill the box inside it. */
export const BORDER = 1;
/** The header's tab height and narrowest tab, and the kit's small icon buttons in the header and the Files bar. */
export const CONTROL = space(8);
/** Header room for the size and close buttons, the gap between them and the gap before them. */
export const HEADER_BUTTONS = CONTROL * 2 + space(1) + space(2);
/** Between the header and the body, and between follow-up records and the field. */
export const PANEL_GAP = platform.desktop ? space(3) : space(4);
/** Files mode: the gap under its bar, and a tree row's padding above and below its icon. */
export const FILES_GAP = platform.desktop ? space(2) : space(3);
export const FILE_ROW_PAD = platform.desktop ? space(1) : space(2);

/** The open panel's padding for its outer width. */
export const panelPad = (width: number): number => (width < 260 ? space(3) : platform.desktop ? space(4) : space(5));

/** The narrowest open panel: two icon-only tabs beside the header buttons, in the narrow padding. */
const FLOOR_WIDTH = BORDER * 2 + panelPad(0) * 2 + CONTROL * 2 + HEADER_BUTTONS;

/** The lowest open panel at this width: the header over the taller body at its least (the field at 2 lines, or the Files bar and one row). */
const floorHeight = (width: number): number =>
  BORDER * 2 +
  panelPad(width) * 2 +
  CONTROL +
  PANEL_GAP +
  Math.max(PANEL_GAP + type.body.line * lines.min, CONTROL + FILES_GAP + icon.box + FILE_ROW_PAD * 2);

const COMPACT_WIDTH = 360;
const COMPACT_HEIGHT = 360;
const COMPACT_WIDTH_RATIO = 0.4;
const COMPACT_HEIGHT_RATIO = 0.56;
const EXPANDED_WIDTH_RATIO = 0.5;
const EXPANDED_HEIGHT_RATIO = 0.84;

export type PanelBox = {
  width: number;
  height: number;
  radius: number;
};

/** Keeps a wanted size at or above its floor and never past the room there is. */
const fit = (want: number, floor: number, room: number): number => Math.min(room, Math.max(floor, want));

/** Computes the fixed bottom-right box for collapsed button, compact panel, or expanded (~half flow) panel; an open panel is never smaller than its content's floor unless the flow has less room. */
export function panelGeometry(
  area: { width: number; height: number },
  open: boolean,
  size: PanelSize,
  panelRadius: number,
): PanelBox {
  if (!open) {
    return { width: FAB_SIZE, height: FAB_SIZE, radius: FAB_RADIUS };
  }
  const availW = Math.max(FAB_SIZE, Math.floor(area.width - PANEL_MARGIN * 2));
  const availH = Math.max(FAB_SIZE, Math.floor(area.height - PANEL_MARGIN * 2));
  const compactW = fit(Math.min(COMPACT_WIDTH, Math.round(area.width * COMPACT_WIDTH_RATIO)), FLOOR_WIDTH, availW);
  const compactH = fit(Math.min(COMPACT_HEIGHT, Math.round(area.height * COMPACT_HEIGHT_RATIO)), floorHeight(compactW), availH);
  if (size === "compact") {
    return { width: compactW, height: compactH, radius: panelRadius };
  }
  const expandedW = fit(Math.round(area.width * EXPANDED_WIDTH_RATIO), compactW, availW);
  const expandedH = fit(Math.round(area.height * EXPANDED_HEIGHT_RATIO), compactH, availH);
  return { width: expandedW, height: expandedH, radius: panelRadius };
}

export function nextPanelSize(size: PanelSize): PanelSize {
  return size === "compact" ? "expanded" : "compact";
}

export type DrawerDetent = "expanded" | "half" | "closed";

export type DrawerGeometry = {
  expandedHeight: number;
  halfHeight: number;
  halfY: number;
  closedY: number;
};

/** Computes phone bottom-drawer snap heights clear of the top safe area and past the bottom safe area when closed. */
export function drawerGeometry(viewportHeight: number, topInset: number, bottomInset: number): DrawerGeometry {
  const top = Math.max(0, Math.ceil(topInset));
  const bottom = Math.max(0, Math.ceil(bottomInset));
  const avail = Math.max(0, Math.floor(viewportHeight - top));
  const usable = Math.max(0, avail - space(6));
  const cap = usable > 0 ? usable : avail;
  const expandedHeight = Math.min(cap, Math.max(Math.min(240, cap), Math.round(cap * 0.88)));
  const maxHalf = Math.max(0, expandedHeight - space(16));
  const halfHeight =
    expandedHeight <= 200
      ? expandedHeight
      : Math.min(expandedHeight, Math.max(Math.min(200, expandedHeight), Math.min(maxHalf, Math.round(cap * 0.56))));
  const halfY = Math.max(0, expandedHeight - halfHeight);
  const closedY = expandedHeight + bottom;
  return { expandedHeight, halfHeight, halfY, closedY };
}

/** Projects a drawer drag release 0.2 s ahead (A7) and picks the nearest of expanded (0), half, or closed. */
export function drawerDetent(y: number, velocityY: number, halfY: number, closedY: number): DrawerDetent {
  const ahead = y + velocityY * 0.2;
  const dExp = Math.abs(ahead);
  const dHalf = Math.abs(ahead - halfY);
  const dClosed = Math.abs(ahead - closedY);
  if (dClosed <= dHalf && dClosed <= dExp) return "closed";
  if (dExp <= dHalf) return "expanded";
  return "half";
}
