import { effect, signal, untracked } from "nsh";
import { t } from "nsh/i18n";
import type { Core } from "../net/core";
import type { ThreadSelection } from "../tree/model";

export const sessionErrorKey = (sel: ThreadSelection | null): string | null => (sel ? `${sel.machine}:${sel.session}` : null);

export type SessionActionsDeps = {
  selected: () => ThreadSelection | null;
  coreFor: (machineId: string | null | undefined) => Core | null;
  onDraftGoal: (on: boolean) => void;
};

/** Encapsulates mid-session config/Goal/Swarm mutations and their per-session inline composer errors. */
export function createSessionActions(deps: SessionActionsDeps) {
  const errors = signal<ReadonlyMap<string, string>>(new Map());

  const setError = (key: string, message: string) => {
    untracked(() => {
      const next = new Map(errors());
      next.set(key, message);
      errors.set(next);
    });
  };

  const clearError = (key: string | null) => {
    if (!key) return;
    untracked(() => {
      if (!errors().has(key)) return;
      const next = new Map(errors());
      next.delete(key);
      errors.set(next);
    });
  };

  const clearAllErrors = () => {
    untracked(() => {
      if (errors().size > 0) errors.set(new Map());
    });
  };

  let lastKey = sessionErrorKey(untracked(deps.selected));
  effect(() => {
    const nextKey = sessionErrorKey(deps.selected());
    if (nextKey !== lastKey) {
      lastKey = nextKey;
      clearAllErrors();
    }
  });

  const updateConfig = async (model: string | null, level: string | null) => {
    const current = deps.selected();
    if (!current) return;
    const key = sessionErrorKey(current)!;
    clearError(key);
    const target = deps.coreFor(current.machine);
    if (!target) {
      setError(key, t("composer.error.config_failed"));
      throw new Error("machine offline");
    }
    try {
      await target.call("session.config", { session: current.session, model, level });
    } catch (e) {
      console.error(`app: session.config failed for ${key}: ${e}`);
      if (sessionErrorKey(deps.selected()) === key) setError(key, t("composer.error.config_failed"));
      throw e;
    }
  };

  const switchGoal = async (on: boolean, replace?: boolean) => {
    const current = deps.selected();
    if (!current) {
      deps.onDraftGoal(on);
      return;
    }
    const key = sessionErrorKey(current)!;
    clearError(key);
    const target = deps.coreFor(current.machine);
    if (!target) {
      setError(key, t("composer.error.goal_failed"));
      throw new Error("machine offline");
    }
    try {
      await target.call("session.goal", replace ? { session: current.session, on, replace: true } : { session: current.session, on });
    } catch (e) {
      console.error(`app: session.goal failed for ${key}: ${e}`);
      if (sessionErrorKey(deps.selected()) === key) setError(key, t("composer.error.goal_failed"));
      throw e;
    }
  };

  return {
    error: () => {
      const key = sessionErrorKey(deps.selected());
      return key ? (errors().get(key) ?? null) : null;
    },
    clearError,
    clearAllErrors,
    updateConfig,
    switchGoal,
  };
}
