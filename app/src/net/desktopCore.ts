import { cleanup, effect, signal } from "nsh";
import { DesktopCore } from "ely/app";
import type { Core } from "./core";

const START_GRACE_MS = 6_000;

/** Auto-starts the bundled `ely` Core daemon on desktop and tracks its brief startup window before showing retry. */
export function useDesktopCoreLauncher(localCore: Core) {
  const starting = signal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const launch = (redial: boolean) => {
    let started = false;
    try {
      started = Boolean(DesktopCore?.ensureStarted?.());
    } catch (e) {
      console.error(`app: failed to start bundled Core: ${e}`);
    }
    if (started && localCore.state() !== "open") {
      starting.set(true);
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        starting.set(false);
      }, START_GRACE_MS);
    }
    if (redial || started) localCore.reconnect();
  };

  effect(() => {
    if (localCore.state() === "open") {
      clearTimer();
      starting.set(false);
    }
  });
  cleanup(clearTimer);

  launch(false);

  return {
    starting,
    retry: () => launch(true),
  };
}
