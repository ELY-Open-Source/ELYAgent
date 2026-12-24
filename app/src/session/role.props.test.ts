import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { Failed, type Core } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Failure } from "../protocol/Failure";
import { tally } from "../tally";
import type { ThreadSelection } from "../tree/model";
import { createSessionActions } from "./actions";
import { newDraft } from "./draft";
import { refusedRole } from "./model";

const agent = (id: string, name: string, models: Record<string, string> = {}): AgentInfo => ({ decl: { id, name, detect: id, command: [id] }, builtin: true, found: { id, path: `/${id}`, version: { Ok: "1" } }, enabled: { on: true, models: Object.keys(models), manual: [] }, checks: null, fit: "worker", checking: false, login: false, catalog: { models: Object.entries(models).map(([m, n]) => ({ id: m, name: n })), current: null, levels: [] } });

/** What Core says when it refuses a Worker role, as `role_refusals_name_the_role_and_its_model_or_agent` in core/tests/protocol/swarm.rs gets it. */
const REFUSALS = {
  undeclared: (role: string, _: string, agent: string): Failure => ({ kind: "invalid", message: `workflow w-1: role ${role}: no agent ${agent}` }),
  unchecked: (role: string, _: string, agent: string): Failure => ({ kind: "not_worker", message: `role ${role}: agent ${agent} has not passed the self-check for Worker use` }),
  off: (role: string, _: string, agent: string): Failure => ({ kind: "agent_disabled", message: `role ${role}: agent ${agent} is not enabled` }),
  model: (role: string, model: string, agent: string): Failure => ({ kind: "model_disabled", message: `role ${role}: model ${model} of agent ${agent} is not enabled` }),
};
const ROLES = ["dev", "de", "v", "agent", "model", "role", "no", "a-b", "r".repeat(249)];
const MODELS = ["m9", "m", "9", "agent", "model", "role", "of", "is", "claude:opus", "a:", ":", "remote-x/claude/fable-5-2[1m]", "[1m]", "m\ufeff9"];
const AGENTS = ["b", "bb", "agent", "model", "role", "is", "x/y", "a:b"];

test("the role and the model or agent shown are the ones Core wrote, whatever words, prefixes of one another or signs they are, by the names the agents have and by id where they have none or none are listed", () => {
  const seen = tally("undeclared by id", "unchecked by id", "off by id", "model by id", "an agent by name", "a model by name");
  const named = AGENTS.map((id, i) => agent(id, `Agent No. ${i}`, Object.fromEntries(MODELS.map((m, j) => [m, `Model No. ${i}.${j}`]))));
  for (const role of ROLES)
    for (const [j, model] of MODELS.entries())
      for (const [i, id] of AGENTS.entries())
        for (const [why, says] of Object.entries(REFUSALS) as [keyof typeof REFUSALS, (typeof REFUSALS)["off"]][]) {
          const failure = says(role, model, id);
          const copy = (m: string, a: string) => (why === "model" ? `Model ${m} for role ${role} is disabled` : `Agent ${a} for role ${role} is unavailable`);
          for (const none of [null, [], [agent("other", "Other")]]) {
            const got = refusedRole(failure, none);
            expect([failure.message, got]).toEqual([failure.message, copy(model, id)]);
            seen.saw(`${why} by id`, got);
          }
          const got = refusedRole(failure, named);
          expect([failure.message, got]).toEqual([failure.message, copy(`Model No. ${i}.${j}`, `Agent No. ${i}`)]);
          seen.saw(why === "model" ? "a model by name" : "an agent by name", got);
        }
  seen.all();
});

test("no role is named when Core refused the main agent or its model, when the workflow's file is wrong, when nothing Core said is known, or when more is said around a refusal", () => {
  const said = [
    "agent b is not enabled", "model m9 of agent b is not enabled", "agent b failed streaming, resume or full-auto in its self-check", "no agent declared with id b", "agent b needs login",
    "workflow w: names use lowercase letters, digits and -", 'workflow w: role name "De v"', "workflow w: role dev appears twice", "workflow w: role dev: agent, model and level are single words", "workflow w: more than 8 Worker roles",
    "workflow w: role main: agent b failed its self-check", "workflow w: the file does not start with ---", 'workflow w: role line "dev b" has no :', 'workflow w: role line "dev: b m l x" needs an agent and at most a model and a level', "workflow w: the role list is not closed with ---",
    'workflow w: role line "role dev: agent b is not enabled" has no :', "no workflow named w", "workflow w has no main role", "",
  ];
  const whole = Object.values(REFUSALS).map((says) => says("dev", "m9", "b").message);
  const around = whole.flatMap((m) => [`x ${m}`, `${m} x`, `${m} .`, `${m}\n`, `\n${m}`, `${m}\n${m}`, `workflow w: ${m}`, m.replace("role", "Role"), m.replace("dev", "dev x"), m.replace("dev", ""), m.replace(/b\b/, "b c")]);
  for (const message of [...said, ...around]) for (const kind of ["invalid", "not_worker", "agent_disabled", "model_disabled"] as const) expect([message, refusedRole({ kind, message }, [agent("b", "Agent B", { m9: "Nine" })])]).toEqual([message, null]);
  expect(refusedRole(null, [agent("b", "Agent B")])).toBeNull();
});

const LISTED = [agent("main", "Main", { m: "M" }), agent("b", "Agent B", { m9: "Nine", m8: "Eight" }), agent("c", "Agent C")];
/** The app's list still says role dev runs model m9 of agent b, both off. */
const OLD = [{ name: "w", roles: [{ name: "dev", agent: "b", model: "m9" }], prompt: "", default: true, builtin: false }];
const off = LISTED.map((a) => (a.decl.id === "b" ? { ...a, enabled: { on: true, models: [], manual: [] } } : a));
const REFUSED: [string, readonly AgentInfo[], Failure, string | null][] = [
  ["the role runs another model now", off, REFUSALS.model("dev", "m8", "b"), "Model Eight for role dev is disabled"],
  ["the role runs another agent now", off.map((a) => (a.decl.id === "b" ? { ...a, enabled: { ...a.enabled, on: false } } : a)), REFUSALS.off("dev", "", "c"), "Agent Agent C for role dev is unavailable"],
  ["another role was added", off, REFUSALS.model("new", "m8", "b"), "Model Eight for role new is disabled"],
  ["the file is wrong now and its old agent gone", LISTED.filter((a) => a.decl.id !== "b"), { kind: "invalid", message: "workflow w: role dev: agent, model and level are single words" }, null],
];

test("a new session refused for a role says what Core says and not what the app last listed of the workflow, and one refused for its own model says so", async () => {
  for (const [why, agents, failure, want] of [...REFUSED, ["its own model", off, { kind: "model_disabled", message: "model m of agent main is not enabled" }, "Selected model is disabled"]] as typeof REFUSED) {
    const draft = newDraft(signal([{ machine: { id: "m", name: "m", online: true }, sessions: [] }]) as never, () => true);
    draft.choose("m");
    draft.edit({ dir: "/r", agent: "main", model: "m", swarm: true });
    await draft.create("go", [], { machine: "m", agents, workflows: OLD }, () => Promise.reject(new Failed(failure))).catch(() => {});
    expect([why, draft.current().error]).toEqual([why, want ?? "Failed to create session"]);
  }
});

test("Swarm refused for a role says so on the session it was asked for, by the names of that session's machine, also once another is open; refused for another reason it says what it said before", async () => {
  for (const [why, agents, failure, want] of [...REFUSED, ["a Worker runs", off, { kind: "running", message: "running" }, "Cannot change Swarm while a Worker is running"]] as typeof REFUSED) {
    const selected = signal<ThreadSelection | null>({ machine: "m", session: "s1", thread: "main" });
    const actions = createSessionActions({
      selected,
      coreFor: () => ({ call: () => Promise.reject(new Failed(failure)) }) as unknown as Core,
      onDraftGoal: () => {},
      listedAgents: (id) => (id === "m" ? agents : null),
    });
    const asked = actions.switchSwarm("w").catch(() => {});
    selected.set({ machine: "n", session: "s2", thread: "main" });
    await asked;
    expect([why, actions.error()]).toEqual([why, null]);
    selected.set({ machine: "m", session: "s1", thread: "main" });
    expect([why, actions.error()]).toEqual([why, want ?? "Failed to update Swarm"]);
  }
});
