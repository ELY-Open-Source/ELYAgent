import { cleanup, effect, signal } from "nsh";
import { DesktopCore } from "ely/app";
import type { Core } from "./core";

const START_GRACE_MS = 6_000;
const REALIGN_RETRY_MS = 30_000;
/** How long another process may hold Core's place without a Core answering before the user is told. */
const HELD_MS = 30_000;

/** Auto-starts the bundled `ely` Core daemon on desktop, tracks its brief startup window before showing retry, and once per run replaces a running Core of another version, wherever it came from, with the bundled one, also when that Core speaks an older protocol, trying again every 30 s while Core reports a session or Worker running. */
export function useDesktopCoreLauncher(localCore: Core) {
  const starting = signal(false);
  /** Another process has held Core's place for `HELD_MS` and no Core answers. */
  const stuck = signal(false);
  let heldTimer: ReturnType<typeof setTimeout> | undefined;
  const freed = () => {
    clearTimeout(heldTimer);
    heldTimer = undefined;
    stuck.set(false);
  };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  // After `held` (`ely link` signing in offline holds Core's lock, or a Core is starting) the launcher looks again each grace period until Core answers; after a start it waits for the user's retry.
  let held = false;
  const grace = () => {
    starting.set(true);
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      starting.set(false);
      if (held && localCore.state() !== "open") launch(false);
    }, START_GRACE_MS);
  };

  const launch = (redial: boolean) =>
    void Promise.resolve()
      .then(() => DesktopCore?.ensureStarted?.() ?? "none")
      .then(
        (found) => {
          held = found === "held";
          if (!held || localCore.state() === "open") freed();
          else heldTimer ??= setTimeout(() => {
            console.warn(`app: another process has held Core's place for ${HELD_MS / 1000} s and no Core answers`);
            stuck.set(true);
          }, HELD_MS);
          const started = found !== "none";
          if (started && localCore.state() !== "open") grace();
          if (redial || started) localCore.reconnect();
        },
        (e: unknown) => {
          console.error(`app: failed to start bundled Core: ${e}`);
          if (redial) localCore.reconnect();
        },
      );

  const tries = signal(0);
  let again: ReturnType<typeof setTimeout> | null = null;
  let aligned = false;
  let asking = false;
  effect(() => {
    tries();
    if (aligned || asking || again !== null) return;
    const idle = localCore.state() === "open" && localCore.listed() && !localCore.sessions().some((s) => s.status === "running");
    if (!idle && !localCore.foreign()) return;
    asking = true;
    DesktopCore.realign().then(
      (done) => {
        asking = false;
        aligned = done !== "busy";
        if (done === "busy") {
          console.info(`app: the running Core is older than the bundled one but busy; trying again in ${REALIGN_RETRY_MS / 1000} s`);
          again = setTimeout(() => {
            again = null;
            tries.set(tries() + 1);
          }, REALIGN_RETRY_MS);
        }
        if (done !== "restarted") return;
        console.info("app: replaced the running Core with the bundled one");
        grace();
        localCore.reconnect();
      },
      (e: unknown) => {
        asking = false;
        aligned = true;
        console.error(`app: replacing the running Core with the bundled one failed: ${e}`);
      },
    );
  });

  effect(() => {
    if (localCore.state() === "open") {
      clearTimer();
      starting.set(false);
      freed();
    }
  });
  cleanup(() => {
    clearTimer();
    clearTimeout(heldTimer);
    if (again !== null) clearTimeout(again);
  });

  launch(false);

  return {
    starting,
    stuck,
    retry: () => {
      freed();
      launch(true);
    },
  };
}
