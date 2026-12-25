import type { Worker } from "../protocol/Worker";
import { platform } from "nsh";
import { space } from "../ui/tokens";

export type PanelMode = "changes" | "files" | "workers" | "followup";
/** The docked panel as the user left it. */
export type Dock = { open: boolean; mode: PanelMode; width: number };
export const PANEL_MODES: readonly PanelMode[] = ["changes", "files", "workers", "followup"];

export const PANEL_MARGIN = platform.desktop ? space(4) : space(5);
export const FAB_SIZE = platform.desktop ? space(10) : space(12);
export const FAB_RADIUS = FAB_SIZE / 2;
/** The header's tab height and narrowest tab, and the kit's small icon buttons in the header and the Files bar. */
export const CONTROL = space(8);
/** Drawer header room for the size and close buttons, the gap between them and the gap before them. */
export const HEADER_BUTTONS = CONTROL * 2 + space(1) + space(2);
/** Between the header and the body, and between follow-up records and the field. */
export const PANEL_GAP = platform.desktop ? space(3) : space(4);
/** Files mode: the gap under its bar, and a tree row's padding above and below its icon. */
export const FILES_GAP = platform.desktop ? space(2) : space(3);
export const FILE_ROW_PAD = platform.desktop ? space(1) : space(2);

/** The docked panel's first width, its narrowest, one keyboard step, and the narrowest thread column beside it. */
export const DOCK = { initial: 420, min: 240, step: 32, thread: 400 } as const;

/** The widest dock: half the row it shares with the thread and no more than leaves the thread its narrowest, never under its own narrowest. */
export const dockMax = (row: number): number => Math.max(DOCK.min, Math.min(Math.floor(row / 2), row - DOCK.thread));

/** A row too narrow for the thread and the narrowest dock side by side: the dock lies over the thread. */
export const dockOver = (row: number): boolean => row < DOCK.thread + DOCK.min;

/** A wanted dock width kept between its narrowest and half the row. */
export const dockWidth = (want: number, row: number): number => Math.min(dockMax(row), Math.max(DOCK.min, Math.round(want)));

export type DrawerDetent = "expanded" | "half" | "closed";

type DrawerGeometry = {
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

/** What a Worker does now, null while idle; an offline machine's Workers are not known to. */
export const workerState = (w: Worker | undefined, online: boolean) => (online && w?.state) || null;
