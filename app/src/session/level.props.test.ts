import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Create } from "../protocol/Create";
import type { MachineSessions } from "../tree/model";
import { newDraft } from "./draft";
import { tally } from "../tally";

const AGENTS = ["a", "b"].map((id) => ({ decl: { id, name: id }, found: { id, path: "/x", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m1", "m2"], manual: [] }, fit: "worker", checking: false, login: false })) as unknown as AgentInfo[];
const LEVELS = { models: [], current: null, levels: ["low", "high"].map((id) => ({ id, name: id })) } as never;

test("I62 property: the thinking level chosen for an agent and model stays through picking that same one again and through every other change of the draft, is what the draft shows and sends, and goes once another agent or model is picked", async () => {
  const seen = tally("the same one again with a level chosen", "another change with a level chosen", "another agent with a level chosen", "another model with a level chosen", "sent with a level");
  await forAll(300, async (rng, log) => {
    const machines = signal<MachineSessions[]>([{ machine: { id: "m", name: "m", online: true }, sessions: [] }]);
    const draft = newDraft(machines, () => true);
    draft.edit({ dir: "/w" });
    let [agent, model] = ["a", "m1"];
    draft.edit({ agent, model });
    let level: string | null = null;
    for (let step = 0; step < 14; step++) {
      const op = rng.pick(["level", "level", "again", "again", "pick", "other"]);
      const was = draft.current();
      if (op === "level") {
        level = rng.pick(["low", "high", null]);
        draft.edit({ level, levelAgent: agent, levelModel: model });
      } else if (op === "again") draft.edit({ agent, model });
      else if (op === "pick") {
        const [a, m] = [rng.pick(["a", "b"]), rng.pick(["m1", "m2"])];
        if (a !== agent || m !== model) level = null;
        [agent, model] = [a, m];
        draft.edit({ agent, model });
      } else draft.edit(rng.pick([{ permission: "ask" }, { swarm: false }, { dir: `/w${step}` }] as const));
      log.push(`${op} ${agent}/${model} ${level}`);
      expect([log.join(), draft.levelFor(agent, model)]).toEqual([log.join(), level]);
      const now = draft.current();
      const kept = was.level && now.level === was.level && now !== was;
      const moved = now.permission !== was.permission || now.swarm !== was.swarm || now.dir !== was.dir;
      seen.saw("the same one again with a level chosen", op === "again" && kept);
      seen.saw("another change with a level chosen", kept && moved);
      seen.saw("another agent with a level chosen", was.level && !now.level && now.agent !== was.agent);
      seen.saw("another model with a level chosen", was.level && !now.level && now.agent === was.agent && now.model !== was.model);
    }
    let sent: Create | null = null;
    await draft.create("go", [], { machine: "m", agents: AGENTS, workflows: [] }, async (_, req) => ((sent = req), { session: { id: "s" } as never, live: true }), () => LEVELS);
    expect([log.join(), sent!.agent, sent!.model, sent!.level ?? null]).toEqual([log.join(), agent, model, level]);
    seen.saw("sent with a level", sent!.level);
  });
  seen.all();
});
