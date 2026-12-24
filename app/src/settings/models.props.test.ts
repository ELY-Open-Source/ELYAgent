import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { AgentInfo } from "../protocol/AgentInfo";
import { DEFAULT_MODEL_VALUE, selectableModels } from "./workflows";
import { tally } from "../tally";

const SPACES = [" ", "\t", "\n", "\u0085", "\u00a0", "\u2003", "\u3000"];

test("I65 property: a role's model menu lists the enabled agent's models that are one word, in order, and never the Default entry's value", async () => {
  const seen = tally("a model named like Default", "a model of two words", "several listed", "agent off");
  await forAll(1000, (rng, log) => {
    const models: string[] = [];
    const words: string[] = [];
    for (let i = rng.int(0, 8); i > 0; i--) {
      const word = rng.pick(["-", "", "m", "--", "-m", "gpt-5", "a/b[1m]", "\ufeff"]);
      const spaced = rng.int(0, 2) === 0;
      const at = rng.int(0, word.length);
      models.push(spaced ? word.slice(0, at) + rng.pick(SPACES) + word.slice(at) : word);
      if (!spaced && word !== "" && word !== "-") words.push(word);
    }
    const on = rng.int(0, 4) > 0;
    const info = { decl: { id: "x" }, enabled: { on, models, manual: [] } } as unknown as AgentInfo;
    log.push(JSON.stringify({ on, models }));
    const listed = selectableModels([info], "x");
    expect(listed).toEqual(on ? words : []);
    expect([DEFAULT_MODEL_VALUE, listed.includes("-")]).toEqual(["-", false]);
    const left = listed.length ? models.filter((m) => !listed.includes(m)) : [];
    const switched = selectableModels([{ ...info, enabled: { ...info.enabled, on: true } }], "x");
    seen.saw("a model named like Default", left.includes(DEFAULT_MODEL_VALUE));
    seen.saw("a model of two words", left.some((m) => SPACES.some((s) => m.includes(s))));
    seen.saw("several listed", listed.length > 1);
    seen.saw("agent off", listed.length === 0 && switched.length > 0);
  });
  seen.all();
});
