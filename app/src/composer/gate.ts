import { cleanup, computed, effect, platform, signal, untracked, type PressEvent } from "nsh";

/** How long, in milliseconds, a request stands before any answer counts, and the user has been turned to it before a key's does. */
export const GRACE = 500;
/** How long after an edit the user counts as writing, wherever the focus went. */
export const STILL = 1000;

/** The events of one press come within this many milliseconds of each other. */
const SOON = 100;

/** What the user writes beside a request: whether something is begun and when that last changed, when they last edited anything, and a way to say they just did. */
export type Writing = { on: () => boolean; at: () => number; editedAt: () => number; edited: () => void };
/** What an answer came from: a mouse or a finger seen going down on the very key, or anything else, a key or a screen reader. */
export type Hand = "pointer" | "keys";

/** The one judgement of whether an answer to a request counts, made against the clock as it comes. `shown` names the request on the screen; `closed` says nothing can be answered now; `own` whether the answers hold words of the user's own. */
export function answerGate(at: { shown: () => string | null; closed: () => boolean; writing?: Writing; own: () => boolean }) {
  const place = computed(() => (at.closed() ? null : at.shown()));
  let stood = { place: null as string | null, since: 0 };
  let turned = -Infinity;
  let down: { name: string; place: string | null; at: number } | null = null;
  const tick = signal(0);
  const again = () => tick.set(untracked(tick) + 1);
  const ownAt = signal(-Infinity);
  effect(() => {
    if (at.own()) ownAt.set(performance.now());
  });
  /** Another request, or this one open again after it was closed, stands anew. */
  const arrive = () => {
    const now = place();
    if (now !== stood.place) [stood, down] = [{ place: now, since: performance.now() }, null];
  };
  effect(() => {
    arrive();
    again();
  });
  /** An edit and a turn at one moment leave the user writing: a field takes the focus as it is typed in. */
  const writes = (now: number) => {
    const w = at.writing;
    const edited = w?.editedAt() ?? -Infinity;
    // While something is open, going on with it is writing again; the last second counts by itself once nothing is.
    const open = Math.max(w?.on() ? w.at() : -Infinity, at.own() ? ownAt() : -Infinity);
    const begun = open !== -Infinity ? Math.max(open, edited) : now - edited < STILL ? edited : -Infinity;
    return begun !== -Infinity && begun >= turned;
  };
  const stands = (now: number) => place() !== null && place() === stood.place && now - stood.since >= GRACE;
  const keys = (now: number) => stands(now) && !writes(now) && now - turned >= GRACE;
  const live = (what: (now: number) => boolean) =>
    computed(() => {
      tick();
      return what(performance.now());
    });
  // What is drawn follows the clock: looked at again when the next of the spans ends.
  effect(() => {
    tick();
    const now = performance.now();
    const ends = [stood.since + GRACE, turned + GRACE, (at.writing?.editedAt() ?? -Infinity) + STILL].filter((end) => end > now);
    if (!ends.length) return;
    const wait = setTimeout(again, Math.min(...ends) - now + 1);
    cleanup(() => clearTimeout(wait));
  });
  /** The user turned from writing to the request. */
  const turn = () => {
    const now = performance.now();
    if (!untracked(() => writes(now))) return;
    turned = now;
    again();
  };
  return {
    turn,
    writing: live(writes),
    /** A pointer's answer counts now. */
    stands: live(stands),
    /** A key's does. */
    keys: live(keys),
    allows: (by: Hand) => untracked(() => (arrive(), by === "pointer" ? stands(performance.now()) : keys(performance.now()))),
    /** For `onPressDown` of the key `name`: some platforms send one for Space too, with no click. */
    down: (name: string) => (e: PressEvent) => {
      turn();
      down = e.clickCount > 0 ? { name, place: untracked(place), at: performance.now() } : null;
    },
    /** For `onPressUp`: the press itself follows at once, or never when it was let go elsewhere. */
    up: () => {
      const was = down;
      setTimeout(() => {
        if (down === was) down = null;
      }, SOON);
    },
    /** For the focus coming to a key: it turns the user to the request, and a press-down but the one that brought it is over. */
    focused: () => {
      turn();
      if (down && performance.now() - down.at > SOON) down = null;
    },
    /** An answer was edited: no press-down before that counts. */
    forget: () => void (down = null),
    /** What pressed the key `name`: a mouse or a finger only when the press tells of its click. */
    hand: (name: string, e?: PressEvent): Hand => {
      const seen = down;
      down = null;
      if (seen?.name === name && seen.place === untracked(place) && e !== undefined && e.clickCount > 0) return "pointer";
      // Space, or a screen reader that moves no focus: it turns to the request, so the next one counts.
      turn();
      return "keys";
    },
  };
}
