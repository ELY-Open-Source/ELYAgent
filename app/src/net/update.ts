import { effect, openUrl, signal, untracked, type OpenUrlResult } from "nsh";
import type { Release } from "../protocol/Release";

export type UpdateState = { kind: "checking" } | { kind: "done"; release: Release; openFailed: boolean } | { kind: "failed"; reason: string };

/** Owns the version card's state: checks through the local Core's `update.check` and opens the release page; one generation drops late replies. */
export function createUpdateCheck(online: () => boolean, call: () => Promise<Release>, open: (url: string) => Promise<OpenUrlResult> = openUrl) {
  const state = signal<UpdateState | null>(null);
  let seq = 0;
  effect(() => {
    if (online()) return;
    seq++;
    untracked(() => {
      const s = state();
      if (s?.kind === "checking") state.set(null);
      else if (s?.kind === "done" && s.openFailed) state.set({ ...s, openFailed: false });
    });
  });
  const check = () => {
    if (!online()) return;
    const n = ++seq;
    state.set({ kind: "checking" });
    call().then(
      (release) => {
        if (n === seq) state.set({ kind: "done", release, openFailed: false });
      },
      (e: unknown) => {
        console.warn(`app: update.check failed: ${e}`);
        if (n === seq) state.set({ kind: "failed", reason: e instanceof Error ? e.message : String(e) });
      },
    );
  };
  const download = () => {
    const s = state();
    if (s?.kind !== "done" || !online()) return;
    const n = ++seq;
    const url = s.release.url;
    state.set({ ...s, openFailed: false });
    const failed = (why: string) => {
      console.error(`app: opening ${url} ${why}`);
      const cur = state();
      if (n === seq && cur?.kind === "done") state.set({ ...cur, openFailed: true });
    };
    open(url).then(
      (res) => {
        if (!res.opened) failed("returned opened=false");
      },
      (e: unknown) => failed(`failed: ${e}`),
    );
  };
  return { online, state, check, download };
}

export type UpdateCheck = ReturnType<typeof createUpdateCheck>;
