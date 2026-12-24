import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { AgentInfo } from "../protocol/AgentInfo";
import { canEnableAgent } from "../settings/agents";
import { agentStatus } from "./Onboarding";

test("I67 property: an agent's first-run state is the first that holds of checking, needs sign-in (as the agents page offers it), unusable, off and ready, and ready ones are ones the composer can use", async () => {
  const states = ["agents.checking", "onboard.agent.login", "agents.fit.unusable", "onboard.agent.off", "onboard.agent.ready"] as const;
  const seen = tally(...states, "a login only the self-check tells of", "a ready one the composer can use");
  await forAll(2000, (rng, log) => {
    const stream = rng.pick([null, "pass", "fail"] as const);
    const info = {
      decl: { id: "a", name: "a", detect: "a", command: ["a"] },
      builtin: rng.bool(),
      found: rng.int(0, 4) === 0 ? null : { id: "a", path: "/a", version: { Ok: "1" } },
      enabled: { on: rng.bool(), models: [], manual: [] },
      checks: stream === null ? null : { stream: { result: stream } },
      fit: rng.pick(["worker", "main_only", "unusable"] as const),
      checking: rng.int(0, 3) === 0,
      login: rng.int(0, 3) === 0,
      caps: rng.bool() ? { resume: false, fork: false, image: false, resource: false, modes: [], auth: rng.bool() ? [{ id: "x", name: "X" }] : [] } : undefined,
    } as unknown as AgentInfo;
    log.push(JSON.stringify(info));
    const auth = (info.caps?.auth.length ?? 0) > 0;
    const asksLogin = info.login || (!info.builtin && stream === "fail" && auth);
    const holds: [string, boolean][] = [
      ["agents.checking", info.checking],
      ["onboard.agent.login", asksLogin],
      ["agents.fit.unusable", info.fit === "unusable"],
      ["onboard.agent.off", !info.enabled.on],
      ["onboard.agent.ready", true],
    ];
    const got = agentStatus(info).key;
    expect(got).toBe(holds.find(([, on]) => on)![0]);
    if (got === "onboard.agent.ready" && info.found) expect(canEnableAgent(info)).toBe(true);
    for (const state of states) seen.saw(state, got === state);
    seen.saw("a login only the self-check tells of", got === "onboard.agent.login" && !info.login);
    seen.saw("a ready one the composer can use", got === "onboard.agent.ready" && canEnableAgent(info));
  });
  seen.all();
});
