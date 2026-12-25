import { signal } from "nsh";
import type { FileText } from "../protocol/FileText";
import type { FilesTarget } from "./files";

/** Remembers how many files the last read diff of each session's turn names, whoever read it: `read` stands in for `diff`. A diff's own lines start with a sign or a space, so only its heads count. */
export function createChanged(diff: (target: FilesTarget, turn: number) => Promise<FileText>) {
  const last = signal<ReadonlyMap<string, { turn: number; n: number }>>(new Map());
  const key = (at: FilesTarget) => `${at.machine}:${at.session}`;
  return {
    read: async (target: FilesTarget, turn: number) => {
      const res = await diff(target, turn);
      const n = res.text.match(/^diff --git /gm)?.length ?? 0;
      const was = last().get(key(target));
      // The flow reads old turns as they scroll in; only the newest one is counted.
      if (!was || turn > was.turn || (turn === was.turn && n !== was.n)) last.set(new Map(last()).set(key(target), { turn, n }));
      return res;
    },
    /** The files the session's `turn` changed; 0 while no one has read it. */
    of: (target: FilesTarget | null, turn: number | null): number => {
      const at = target && last().get(key(target));
      return at && at.turn === turn ? at.n : 0;
    },
  };
}
