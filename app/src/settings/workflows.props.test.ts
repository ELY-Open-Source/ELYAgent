import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Workflow } from "../protocol/Workflow";
import { BUILTIN_WORKFLOW, buildWorkflow, newWorkflowDraft, nextCopyName, type RoleDraft } from "./workflows";

/** Unicode White_Space (what Rust trims and Core's single-word check rejects), then U+FEFF and U+200B, which are not. */
const SPACES = ["\t", "\n", "\v", "\f", "\r", " ", "\u0085", "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff", "\u200b"];
/** A word with one character of SPACES alone, at its start, in its middle or at its end. */
const word = (rng: Rng) => {
  const base = rng.pick(["m", "mx", "m-2", "-", ""]);
  const at = rng.int(0, base.length);
  return rng.int(0, 2) === 0 ? base : `${base.slice(0, at)}${rng.pick(SPACES)}${base.slice(at)}`;
};

function agent(id: string, fit: AgentInfo["fit"], on: boolean, models: string[]): AgentInfo {
  return { decl: { id, name: id, detect: id, command: [id] }, builtin: true, found: null, enabled: { on, models, manual: [] }, checks: null, fit, checking: false, login: false };
}

/** Core's save of a new workflow: `check` (core/src/workflow.rs:77-97), `check_agents` (:100-113) and `usable` (core/src/agents.rs:537-547), against the page's agents list. */
function coreAccepts(w: Workflow, agents: readonly AgentInfo[]): boolean {
  const word = (s: string) => s.length >= 1 && s.length <= 249 && /^[a-z0-9-]+$/.test(s);
  const single = (s: string) => s.length > 0 && s !== "-" && !/\p{White_Space}/u.test(s);
  if (!word(w.name) || w.name.length > 64 || w.name === BUILTIN_WORKFLOW) return false;
  if (w.roles.filter((r) => r.name !== "main").length > 8) return false;
  return w.roles.every((r, i) => {
    const info = agents.find((a) => a.decl.id === r.agent);
    const fieldsOk = [r.agent, r.model, r.level].every((f) => f == null || single(f));
    const fitOk = r.name === "main" ? info?.fit !== "unusable" : info?.fit === "worker";
    return word(r.name) && !w.roles.slice(0, i).some((o) => o.name === r.name) && fieldsOk && info !== undefined && fitOk && info.enabled.on && info.fit !== "unusable" && (r.model == null || info.enabled.models.includes(r.model));
  });
}

test("I65 property: buildWorkflow accepts a new workflow iff Core saves it, given the same agents list, and keeps each field as Core reads it", async () => {
  await forAll(3000, (rng, log) => {
    const models = Array.from({ length: 4 }, () => word(rng));
    const agents = [
      agent("claude", rng.pick(["worker", "main_only", "unusable"] as const), rng.int(0, 4) > 0, models.filter(() => rng.bool())),
      agent("codex", "worker", rng.int(0, 4) > 0, ["m", ...models.filter(() => rng.bool())]),
    ];
    let key = 0;
    const clean = rng.int(0, 3) === 0;
    const odd = () => !clean && rng.int(0, 4) === 0;
    const roles: RoleDraft[] = Array.from({ length: rng.int(0, 10) }, (_, i) => ({
      key: key++,
      name: odd() ? rng.pick(["dev", "qa", "main", "Dev", "", " dev", "x".repeat(250)]) : `r${clean || rng.bool() ? i : 0}`,
      agent: odd() ? rng.pick(["claude", "gone", " codex", ""]) : "codex",
      model: odd() ? rng.pick([...models, word(rng)]) : rng.pick(["", "m"]),
      level: odd() ? word(rng) : rng.pick(["", "high"]),
    }));
    const draft = { ...newWorkflowDraft(), name: rng.pick(["w", "ely", "W", " w ", "a".repeat(65), "w-1"]), roles, prompt: "p" };
    const built = buildWorkflow(draft, agents);
    log.push(JSON.stringify({ agents: agents.map((a) => [a.fit, a.enabled]), draft }), JSON.stringify(built));
    const trim = (text: string) => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    const typed: Workflow = { name: trim(draft.name), roles: roles.map((r) => ({ name: trim(r.name), agent: trim(r.agent), model: trim(r.model) || null, level: trim(r.level) || null })), prompt: "p", default: false, builtin: false };
    if (built.ok) expect(built.workflow).toEqual(typed);
    if (!typed.roles.some((r) => r.name === "main")) expect(built.ok).toBe(coreAccepts(typed, agents));
  });
});

test("I65 property: a copy name is a valid workflow name that no listed workflow and not ely has", async () => {
  await forAll(800, (rng, log) => {
    const base = rng.pick(["w", "ely", "a".repeat(64), `${"b".repeat(58)}-copy`, "x-", "-"]);
    const taken = Array.from({ length: rng.int(0, 12) }, (_, i) => (i === 0 ? `${base.slice(0, 59).replace(/-+$/, "") || "w"}-copy` : `${base.slice(0, 57).replace(/-+$/, "") || "w"}-copy-${rng.int(2, 12)}`));
    const existing = taken.map((name) => ({ name, roles: [], prompt: "", default: false, builtin: false }));
    const name = nextCopyName(base, existing);
    log.push(JSON.stringify({ base, taken }), name);
    expect(name.length <= 64 && /^[a-z0-9-]+$/.test(name)).toBe(true);
    expect(taken.includes(name) || name === BUILTIN_WORKFLOW).toBe(false);
  });
});
