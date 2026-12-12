import { platform } from "nsh";
import { space } from "../ui/tokens";

export type PanelMode = "followup" | "files";
export type PanelSize = "compact" | "expanded";

export const PANEL_MARGIN = platform.desktop ? space(4) : space(5);
export const FAB_SIZE = platform.desktop ? space(10) : space(12);
export const FAB_RADIUS = FAB_SIZE / 2;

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

/** Computes the fixed bottom-right box for collapsed button, compact panel, or expanded (~half flow) panel. */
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
  const compactW = Math.min(availW, COMPACT_WIDTH, Math.max(FAB_SIZE, Math.round(area.width * COMPACT_WIDTH_RATIO)));
  const compactH = Math.min(availH, COMPACT_HEIGHT, Math.max(FAB_SIZE, Math.round(area.height * COMPACT_HEIGHT_RATIO)));
  if (size === "compact") {
    return { width: compactW, height: compactH, radius: panelRadius };
  }
  const expandedW = Math.min(availW, Math.max(FAB_SIZE, Math.round(area.width * EXPANDED_WIDTH_RATIO)));
  const expandedH = Math.min(availH, Math.max(compactH, Math.round(area.height * EXPANDED_HEIGHT_RATIO)));
  return { width: expandedW, height: expandedH, radius: panelRadius };
}

export function nextPanelSize(size: PanelSize): PanelSize {
  return size === "compact" ? "expanded" : "compact";
}
