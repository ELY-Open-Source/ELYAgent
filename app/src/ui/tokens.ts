/** App-level UI tokens every screen is reviewed against: type, 4 px spacing, 18 px icons in 24 px boxes, one accent. */
export const type = {
  title: { size: 18, weight: 600 },
  titleStrong: { size: 18, weight: 700 },
  body: { size: 16, weight: 400 },
  bodyStrong: { size: 16, weight: 500 },
  small: { size: 14, weight: 400 },
  smallStrong: { size: 14, weight: 500 },
} as const;

export const space = (steps: number): number => steps * 4;

export const icon = { size: 18, stroke: 1.5, box: 24 } as const;

/** Neutral surfaces carry 90% of the screen; the theme's `primary` is the single 10% accent. */
export const color = { accent: "primary", surface: "background", text: "foreground", muted: "muted-foreground" } as const;

/** Opacity of a control that is disabled because its machine is offline. */
export const dim = 0.45;
