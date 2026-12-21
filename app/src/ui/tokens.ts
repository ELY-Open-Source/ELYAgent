import { platform } from "nsh";

/** App-level UI tokens every screen is reviewed against (A11, A94): type with its line height (titles bold, body regular), 4 px spacing, icon boxes, one accent; the desktop's are compact (T52). */
export const type = platform.desktop
  ? ({
      title: { size: 15, weight: 700, line: 20 },
      titleStrong: { size: 15, weight: 700, line: 20 },
      body: { size: 13, weight: 400, line: 20 },
      bodyStrong: { size: 13, weight: 500, line: 20 },
      small: { size: 12, weight: 400, line: 16 },
      smallStrong: { size: 12, weight: 500, line: 16 },
    } as const)
  : ({
      title: { size: 18, weight: 700, line: 28 },
      titleStrong: { size: 18, weight: 700, line: 28 },
      body: { size: 16, weight: 400, line: 24 },
      bodyStrong: { size: 16, weight: 500, line: 24 },
      small: { size: 14, weight: 400, line: 20 },
      smallStrong: { size: 14, weight: 500, line: 20 },
    } as const);

/** Markdown parts at weights the shipped fonts have (A102): the text view's own strong is 600, and its code takes the weight around it. */
export const markdown = { strong: { fontWeight: 700 }, code: { fontWeight: 400 }, keyboard: { fontWeight: 400 }, math: { fontWeight: 400 } } as const;

export const space = (steps: number): number => steps * 4;

/** The box a 16 pt glyph (`Icon size="small"`) is centered in. */
export const icon = { box: platform.desktop ? 20 : 24 } as const;

/** Desktop row heights (A11): a row of text, and a row that holds a 32 pt control. */
export const row = { text: 28, control: 32 } as const;

/** The input card's and the follow-up field's height in lines: 2 when empty, 8 before it scrolls. */
export const lines = { min: 2, max: 8 } as const;

/** The width the conversation and its input card share, centered in the main column. */
export const content = 720;

/** Horizontal padding shared by ThreadHeader, WorkerStrip, Flow, and Composer so every width aligns; 1.5 times the 4 px grid's usual (A94). */
export function columnPadX(viewportWidth: number): number {
  if (platform.desktop) return space(6);
  return viewportWidth > 0 && viewportWidth < 360 ? space(4.5) : space(6);
}

/** Available phone height below which header + 3-line input + wrapped composer controls no longer fit without compacting. */
export const COMPACT_COMPOSER_HEIGHT =
  space(15) + type.body.line * 3 + row.control * 4 + space(12) + space(13);

export function isCompactHeight(availableHeight: number): boolean {
  return !platform.desktop && availableHeight > 0 && availableHeight < COMPACT_COMPOSER_HEIGHT;
}

/** Machined Orthographic Industrial radii (A48): 2 px keys, 4 px controls/chips, 6 px panels/cards. */
export const radius = { key: 2, control: 4, panel: 6 } as const;

/** Neutral surfaces carry 90% of the screen; the theme's `accent` is the single 10% accent (vermilion on Orthographic). */
export const color = { accent: "accent", surface: "background", text: "foreground", muted: "muted-foreground" } as const;

/** Opacity of a control that is disabled because its machine is offline. */
export const dim = 0.45;
