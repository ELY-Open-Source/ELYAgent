import type { ComposerState } from "../composer/state";
import type { Core } from "../net/core";
import type { FollowupStore } from "../panel/followup";

/** Drops the drafts and follow-ups of the sessions `machine` no longer has, once its Core can say which it has. */
export function dropGone(machine: string, core: Pick<Core, "present">, followups: Pick<FollowupStore, "pruneMachine">, drafts: Pick<ComposerState, "prunePrefix">): void {
  const ids = core.present();
  if (!ids) return;
  followups.pruneMachine(machine, ids);
  drafts.prunePrefix(`${machine}:`, new Set(ids.map((id) => `${machine}:${id}`)));
}
