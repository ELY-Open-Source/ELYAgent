import { signal } from "nsh";

/** The widest the conversation and its input card get; `full` leaves them the main column. */
const WIDTHS = { narrow: 700, default: 820, wide: 1040, full: undefined } as const;
export type ChatWidth = keyof typeof WIDTHS;
export const CHAT_WIDTHS = Object.keys(WIDTHS) as readonly ChatWidth[];

/** The user's choice, which `PrefsStore` keeps; read by every part of the column, so they stay in line. */
export const chatWidth = signal<ChatWidth>("default");
/** The style that centers a part of the conversation's column at the chosen width. */
export const chatColumn = () => ({ width: "100%", maxWidth: WIDTHS[chatWidth()], alignSelf: "center" }) as const;
