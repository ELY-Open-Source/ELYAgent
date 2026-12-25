import { cleanup, effect, keymap, platform, signal, untracked } from "nsh";

/** A message sent, by its number in the thread, which stays when earlier pages are read in. */
export type Sent = { seq: number; text: string };

/** Up in an empty input brings back the session's last message, then earlier ones; Down goes the other way, to the empty input at the end. An edited message is a draft like any other, and the arrows are the caret's again. */
export function recall(at: { key: () => string; text: () => string; caret: () => { start: number; end: number } | null; ready: () => boolean; sent: () => readonly Sent[]; put: (text: string) => void }) {
  const shown = signal<{ key: string; seq: number; text: string } | null>(null);
  const browsing = () => {
    const s = shown();
    return s !== null && s.key === at.key() && s.text === at.text() ? s : null;
  };
  const go = (to: Sent | undefined) => {
    shown.set(to ? { key: at.key(), ...to } : null);
    at.put(to?.text ?? "");
  };
  effect(() => {
    if (!platform.desktop || !at.ready()) return;
    const [text, now, caret] = [at.text(), browsing(), at.caret()];
    const { start, end } = caret ?? { start: text.length, end: text.length };
    const up = (text === "" || now !== null) && !text.slice(0, start).includes("\n");
    const down = now !== null && !text.slice(end).includes("\n");
    const older = () => {
      const to = untracked(at.sent).findLast((m) => now === null || m.seq < now.seq);
      if (to) go(to);
    };
    const newer = () => go(untracked(at.sent).find((m) => m.seq > now!.seq));
    if (up || down) cleanup(keymap.bind({ ...(up ? { up: older } : {}), ...(down ? { down: newer } : {}) }, { when: "always", overFocused: true }));
  });
}
