import { createAnimatedValue, platform, reduceMotion } from "nsh";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { FADE, slide } from "../ui/motion";
import { type Block, startSeq } from "./model";

/** What comes in: the user's own message, or another row. */
type Kind = "sent" | "row";
/** More new rows than this at once are a catch-up, not things happening one by one. */
const MANY = 6;
/** A row not drawn this long after its event is no longer new. */
const FRESH = 1000;

/** Which rows come in with motion: each only once, earned by its first event arriving after all seen before, never by being drawn, so pages, rereads, dropped rows and reused cells play nothing. */
export class Arrivals {
  private mark: number | null = null;
  private due = new Map<string, { kind: Kind; at: number }>();

  /** Takes in the events held now and their blocks; `follows` while the list keeps to its end. */
  note(events: readonly ThreadEvent[], blocks: readonly Block[], follows: boolean, now = Date.now()): void {
    const last = events.at(-1)?.seq;
    if (last === undefined) return;
    const since = this.mark;
    this.mark = Math.max(since ?? 0, last);
    if (since === null) return;
    for (const [key, { at }] of this.due) if (now - at > FRESH) this.due.delete(key);
    const fresh: Block[] = [];
    for (let i = blocks.length - 1; i >= 0 && startSeq(blocks[i]) > since; i--) fresh.push(blocks[i]);
    if (!follows || fresh.length > MANY) return;
    for (const b of fresh) this.due.set(b.key, { kind: b.type === "user" ? "sent" : "row", at: now });
  }

  /** How the row `key` comes in, told once; null when it is just there. */
  take(key: string, now = Date.now()): Kind | null {
    const due = this.due.get(key);
    this.due.delete(key);
    return due && now - due.at <= FRESH ? due.kind : null;
  }
}

/** A row's rise: a sent message from 12 pt below at .98, another row from 4 pt below; opacity alone under reduced motion. */
const RISE = { sent: { y: 12, scale: 0.98, ms: platform.desktop ? 240 : 280 }, row: { y: 4, scale: 1, ms: 180 } } as const;

/** The values a list cell's row comes in with, set anew whenever the cell takes another row. */
export function entry() {
  const opacity = createAnimatedValue(1);
  const y = createAnimatedValue(0);
  const scale = createAnimatedValue(1);
  return {
    style: { opacity, translate: [0, y] as [number, typeof y], scale },
    play(kind: Kind | null) {
      const still = kind === null || reduceMotion();
      y.set(still ? 0 : RISE[kind].y);
      scale.set(still ? 1 : RISE[kind].scale);
      opacity.set(kind === null ? 1 : 0);
      if (kind === null) return;
      if (still) return void opacity.timing(1, { duration: FADE });
      for (const [value, to] of [[opacity, 1], [y, 0], [scale, 1]] as const) void slide(value, to, RISE[kind].ms);
    },
  };
}
