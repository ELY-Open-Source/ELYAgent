import { effect, locale, openUrl, signal, untracked, type OpenUrlResult } from "nsh";
import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit, shellInfo, type AppUpdate, type UpdateProgress } from "nsh/updater";
import type { Release } from "../protocol/Release";

/** The app's own updater (`nsh/updater`): Windows and macOS install, Android and iOS get a page. */
export type AppSource = {
  kind: "app";
  current: string | null;
  check: (locale: string) => Promise<AppUpdate | null>;
  download: (progress: (p: UpdateProgress) => void) => Promise<void>;
  restart: () => Promise<void>;
  onQuit: () => Promise<void>;
};
/** The local Core's `update.check`: Linux, whose AppImage and deb the app cannot replace. */
export type CoreSource = { kind: "core"; online: () => boolean; call: () => Promise<Release> };

export const nshSource = (): AppSource => ({
  kind: "app",
  current: shellInfo().version ?? null,
  check: (tag) => checkForUpdate({ locale: tag }),
  download: (progress) => downloadUpdate(progress),
  restart: installAndRestart,
  onQuit: installOnQuit,
});

export type Offer = { version: string; notes: string | null; install: boolean; url: string };
export type UpdateState =
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; offer: Offer; openFailed: boolean }
  | { kind: "downloading"; offer: Offer; received: number; total: number | null }
  | { kind: "ready"; offer: Offer }
  | { kind: "installing"; offer: Offer }
  | { kind: "scheduled"; offer: Offer }
  | { kind: "failed"; reason: string; offer: Offer | null };

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Owns the version card: checks, downloads and installs; while `busy` (a local session runs) it installs on quit only; one generation drops late replies. */
export function createUpdates(source: AppSource | CoreSource, busy: () => boolean, open: (url: string) => Promise<OpenUrlResult> = openUrl) {
  const state = signal<UpdateState | null>(null);
  const current = signal<string | null>(source.kind === "app" ? source.current : null);
  const online = source.kind === "core" ? source.online : () => true;
  const pending = signal(false);
  let seq = 0;
  effect(() => {
    if (online()) return;
    seq++;
    untracked(() => {
      const s = state();
      if (s?.kind === "checking") state.set(null);
      if (s?.kind === "available" && s.openFailed) state.set({ ...s, openFailed: false });
    });
  });
  const fail = (n: number, what: string, offer: Offer | null) => (e: unknown) => {
    console.error(`app: update ${what} failed: ${e}`);
    if (n === seq) state.set({ kind: "failed", reason: reason(e), offer });
  };
  const check = () => {
    if (!online() || pending() || state()?.kind === "scheduled") return;
    const n = ++seq;
    state.set({ kind: "checking" });
    const found = (offer: Offer | null) => {
      if (n === seq) state.set(offer ? { kind: "available", offer, openFailed: false } : { kind: "latest" });
    };
    if (source.kind === "app") {
      source.check(locale()).then((u) => found(u && { version: u.version, notes: u.notes ?? null, install: u.canInstall, url: u.url }), fail(n, "check", null));
    } else {
      source.call().then((r) => {
        if (n === seq) current.set(r.current);
        found(r.newer ? { version: r.latest, notes: null, install: false, url: r.url } : null);
      }, fail(n, "check", null));
    }
  };
  const get = () => {
    const s = state();
    if (s?.kind !== "available" || !online()) return;
    const n = ++seq;
    const offer = s.offer;
    if (!offer.install || source.kind !== "app") {
      state.set({ ...s, openFailed: false });
      const failed = (why: string) => {
        console.error(`app: opening ${offer.url} ${why}`);
        const cur = state();
        if (n === seq && cur?.kind === "available") state.set({ ...cur, openFailed: true });
      };
      open(offer.url).then((res) => !res.opened && failed("returned opened=false"), (e: unknown) => failed(`failed: ${e}`));
      return;
    }
    state.set({ kind: "downloading", offer, received: 0, total: null });
    source
      .download((p) => {
        if (n === seq) state.set({ kind: "downloading", offer, received: p.received, total: p.total ?? null });
      })
      .then(() => {
        console.info(`app: update ${offer.version} downloaded`);
        if (n === seq) state.set({ kind: "ready", offer });
      }, fail(n, "download", offer));
  };
  const install = () => {
    const s = state();
    if ((s?.kind !== "ready" && s?.kind !== "scheduled") || source.kind !== "app" || pending()) return;
    const offer = s.offer;
    if (busy()) {
      if (s.kind === "scheduled") return;
      const n = ++seq;
      pending.set(true);
      source
        .onQuit()
        .then(() => {
          console.info(`app: update ${offer.version} installs on quit`);
          if (n === seq) state.set({ kind: "scheduled", offer });
        }, fail(n, "install on quit", offer))
        .finally(() => pending.set(false));
      return;
    }
    const n = ++seq;
    state.set({ kind: "installing", offer });
    console.info(`app: installing update ${offer.version} and restarting`);
    source.restart().then(
      () => fail(n, "restart", offer)(new Error("installAndRestart resolved without restarting")),
      fail(n, "restart", offer),
    );
  };
  return { online, current, state, busy, pending, check, get, install };
}

export type Updates = ReturnType<typeof createUpdates>;

/** Checks when the source is ready and nothing has been looked up yet; the app calls it at startup and the card when shown. */
export function checkOnce(u: Updates): void {
  effect(() => {
    if (u.online() && u.state() === null) untracked(u.check);
  });
}
