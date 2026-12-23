import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Caps } from "../protocol/Caps";
import type { Choice } from "../protocol/Choice";
import type { Command } from "../protocol/Command";
import type { Permission } from "../protocol/Permission";
import type { Session } from "../protocol/Session";
import type { Workflow } from "../protocol/Workflow";

/** One menu item in the agent/model selector; `model` is null when an enabled agent has no enabled models listed. */
export type AgentChoice = {
  value: string;
  agent: string;
  model: string | null;
  label: string;
  spoken?: string;
  group: string | null;
  display: string;
};

export type WorkflowChoice = {
  value: string;
  label: string;
  isDefault: boolean;
};

const SEP = "\u001f";
/** Sentinel menu value for leaving the agent's default thinking level untouched. */
export const DEFAULT_LEVEL = "\u001f";

/** Encodes an agent and optional model as a collision-free option value. */
export const agentKey = (agent: string, model: string | null | undefined): string => `${agent}${SEP}${model ?? ""}`;

/** The name the agent gives model `id` (A103); the id while the agent's catalog lacks it or another model has the same name. */
export function modelName(catalog: AgentCatalog | null | undefined, id: string): string {
  const name = catalog?.models.find((m) => m.id === id)?.name.trim();
  return name && !catalog!.models.some((m) => m.id !== id && m.name.trim() === name) ? name : id;
}

/** What screen readers hear for model `id`: its name, then its id where they differ. */
export function modelSpoken(catalog: AgentCatalog | null | undefined, id: string): string {
  const name = modelName(catalog, id);
  return name === id ? id : `${name}, ${id}`;
}

/** Selectable agent/model pairs matching Core's `usable`: installed, enabled, fit != unusable, enabled models only. */
export function agentChoices(agents: readonly AgentInfo[]): AgentChoice[] {
  const out: AgentChoice[] = [];
  for (const a of agents) {
    if (!a.found || !a.enabled.on || a.fit === "unusable") continue;
    if (a.enabled.models.length > 0) {
      for (const model of a.enabled.models) {
        out.push({
          value: agentKey(a.decl.id, model),
          agent: a.decl.id,
          model,
          label: modelName(a.catalog, model),
          spoken: modelSpoken(a.catalog, model),
          group: a.decl.name,
          display: `${a.decl.name} · ${modelName(a.catalog, model)}`,
        });
      }
    } else {
      out.push({
        value: agentKey(a.decl.id, null),
        agent: a.decl.id,
        model: null,
        label: a.decl.name,
        group: null,
        display: a.decl.name,
      });
    }
  }
  return out;
}

/** Enabled model choices for a single agent, used when switching models mid-session without changing agents. */
export function modelChoicesForAgent(agents: readonly AgentInfo[], agentId: string | null): AgentChoice[] {
  if (!agentId) return [];
  const a = agents.find((entry) => entry.decl.id === agentId);
  if (!a || !a.found || !a.enabled.on || a.fit === "unusable" || a.enabled.models.length === 0) return [];
  return a.enabled.models.map((model) => ({
    value: agentKey(a.decl.id, model),
    agent: a.decl.id,
    model,
    label: modelName(a.catalog, model),
    spoken: modelSpoken(a.catalog, model),
    group: null,
    display: `${a.decl.name} · ${modelName(a.catalog, model)}`,
  }));
}

/** Human-readable label for a session's agent and optional model. */
export function formatAgentChoice(agent: string, model: string | null | undefined, agents: readonly AgentInfo[]): string {
  const info = agents.find((a) => a.decl.id === agent);
  const name = info?.decl.name ?? agent;
  return model ? `${name} · ${modelName(info?.catalog, model)}` : name;
}

/** What screen readers hear for a session's agent and optional model, the model with its id. */
export function spokenAgentChoice(agent: string, model: string | null | undefined, agents: readonly AgentInfo[]): string {
  const info = agents.find((a) => a.decl.id === agent);
  const name = info?.decl.name ?? agent;
  return model ? `${name}, ${modelSpoken(info?.catalog, model)}` : name;
}

export function workflowChoices(workflows: readonly Workflow[]): WorkflowChoice[] {
  return workflows.map((w) => ({ value: w.name, label: w.name, isDefault: w.default }));
}

/** The workflow marked default, or the first available workflow when none is flagged. */
export function defaultWorkflow(workflows: readonly Workflow[]): string | null {
  return (workflows.find((w) => w.default) ?? workflows[0])?.name ?? null;
}

/** The commands a new session of `agent` in `dir` offers before its own: those of the agent's latest session with commands in `dir`, else in any folder. */
export function recentCommands(sessions: readonly Session[], agent: string | null, dir: string): readonly Command[] {
  const latest = (list: readonly Session[]) => list.reduce<Session | null>((best, s) => (!best || s.active > best.active ? s : best), null);
  const offered = sessions.filter((s) => s.agent === agent && s.commands?.length);
  return (latest(offered.filter((s) => s.dir === dir)) ?? latest(offered))?.commands ?? [];
}

/** Resolves the active draft agent/model against currently enabled choices. */
export function pickAgent(choices: readonly AgentChoice[], agent: string | null, model: string | null): AgentChoice | null {
  if (!choices.length) return null;
  if (agent) {
    const exact = choices.find((c) => c.agent === agent && c.model === model);
    if (exact) return exact;
    const sameAgent = choices.find((c) => c.agent === agent);
    if (sameAgent) return sameAgent;
  }
  return choices[0];
}

/** Resolves the active draft workflow against available workflows, falling back to the default workflow. */
/** True unless the agent's caps are known and list no `plan` mode, the id Core switches to. */
export const offersPlan = (caps: Caps | null | undefined) => !caps || caps.modes.some((m) => m.id === "plan");

/** The permission modes in menu order. */
export const PERMISSIONS: readonly Permission[] = ["auto", "ask", "plan", "full"];

/** A draft's mode as shown and sent: Plan falls back to auto when the main agent is known to lack a plan mode. */
export function draftPermission(chosen: Permission, caps: Caps | null | undefined): Permission {
  return chosen === "plan" && !offersPlan(caps) ? "auto" : chosen;
}

export function pickWorkflow(workflows: readonly Workflow[], current: string | null): string | null {
  if (current && workflows.some((w) => w.name === current)) return current;
  return defaultWorkflow(workflows);
}

/** Cached thought levels applicable to `model` (only when `catalog` has levels for that model or is model-independent). */
export function cachedLevelsFor(catalog: AgentCatalog | null | undefined, model: string | null): readonly Choice[] {
  if (!catalog || catalog.levels.length === 0) return [];
  if (model !== null && catalog.current !== null && catalog.current !== model) return [];
  return catalog.levels;
}

/** Resolves a draft thinking level against the currently cached levels, clearing stale values. */
export function pickLevel(levels: readonly Choice[], current: string | null): string | null {
  if (!current) return null;
  return levels.some((l) => l.id === current) ? current : null;
}

/** True when Send should accept presses: online, permitted by caller, non-blank text, not mid-request, and a valid target exists. */
export function canSend(params: {
  text: string;
  online: boolean;
  sending: boolean;
  locked: boolean;
  swarm: boolean;
  agent: string | null;
  workflow: string | null;
  ready?: boolean;
}): boolean {
  if (params.ready === false || !params.online || params.sending || params.text.trim().length === 0) return false;
  if (params.locked) return true;
  return params.agent !== null && (!params.swarm || params.workflow !== null);
}
