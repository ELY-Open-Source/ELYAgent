import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { createComposerState } from "./state";
import { tally } from "../tally";

test("I63 property: a session or machine that is gone leaves no draft number behind, and the others keep theirs", async () => {
  const seen = tally("one gone", "one of the machine kept", "all of a machine gone, the other's kept");
  await forAll(300, (rng, log) => {
    const state = createComposerState();
    const keys = ["m:a", "m:b", "n:a", "n:b", "new:1"];
    const gens = new Map<string, number>();
    for (let step = 0; step < 25; step++) {
      const had = keys.filter((k) => state.draftGen(k) > 0);
      let pruned: string | null = null;
      const key = rng.pick(keys);
      if (rng.int(0, 3) > 0) {
        log.push(`type ${key}`);
        state.setDraft(key, `text ${step}`);
        const now = state.draftGen(key);
        expect(now > Math.max(0, ...gens.values())).toBe(true);
        gens.set(key, now);
      } else {
        const prefix = rng.pick(["m:", "n:"]);
        const kept = rng.bool() ? new Set(keys.filter(() => rng.bool())) : undefined;
        log.push(`drop ${prefix} but ${[...(kept ?? [])].join(" ")}`);
        state.prunePrefix((pruned = prefix), kept);
        for (const k of [...gens.keys()]) if (k.startsWith(prefix) && !kept?.has(k)) gens.delete(k);
      }
      expect(keys.map((k) => [k, state.draftGen(k)])).toEqual(keys.map((k) => [k, gens.get(k) ?? 0]));
      if (pruned === null) continue;
      const gone = had.filter((k) => state.draftGen(k) === 0);
      const left = had.filter((k) => state.draftGen(k) > 0);
      seen.saw("one gone", gone.length);
      seen.saw("one of the machine kept", gone.length && left.some((k) => k.startsWith(pruned!)));
      seen.saw("all of a machine gone, the other's kept", gone.length > 1 && left.some((k) => /^[mn]:/.test(k)) && !left.some((k) => k.startsWith(pruned!)));
    }
  });
  seen.all();
});
