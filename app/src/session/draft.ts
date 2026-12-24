import type { Attach } from "../protocol/Attach";
import { batch, effect, signal } from "nsh";
import { t } from "nsh/i18n";
import { agentChoices, cachedLevelsFor, draftPermission, pickAgent, pickLevel, pickWorkflow } from "../composer/model";
import type { Catalog } from "../net/catalog";
import { Failed } from "../net/core";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Create } from "../protocol/Create";
import type { Permission } from "../protocol/Permission";
import type { Session } from "../protocol/Session";
import type { ComposerState } from "../composer/state";
import type { MachineSessions } from "../tree/model";
import { classifyCreateError, createRequest, pickMachine, refusedRole, usedDirectories } from "./model";

export type Draft = {
  machine: string | null;
  /** Machine id that owns `dir`, `agent`, `model`, `workflow`; preserved across all-offline dips so a fallback machine never inherits stale values. */
  owner: string | null;
  dir: string;
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  level: string | null;
  /** Agent and model that `level` was selected for; prevents automatic fallback to another agent/model from inheriting it. */
  levelAgent: string | null;
  levelModel: string | null;
  workflow: string | null;
  permission: Permission;
  /** Why the last send failed, until the next send or a change of machine, folder, agent or workflow. */
  error: string | null;
  /** The last send failed because another session runs in its folder (A84). */
  dirBusy: boolean;
  rev: number;
};

export type Created = { session: Session; live: boolean };

const fresh = (rev: number): Draft => ({
  machine: null,
  owner: null,
  dir: "",
  goal: false,
  swarm: false,
  agent: null,
  model: null,
  level: null,
  levelAgent: null,
  levelModel: null,
  workflow: null,
  permission: "auto",
  error: null,
  dirBusy: false,
  rev,
});

/** The new session being written; `rev` numbers each draft so a create reply for an earlier one never lands on a later one. `drafting` is false while another session is open. */
export function newDraft(machines: () => readonly MachineSessions[], drafting: () => boolean) {
  const state = signal<Draft>(fresh(0));
  const creating = signal<number | null>(null);
  const machine = () => pickMachine(machines(), state().machine);
  const owner = () => machine()?.id ?? state().owner;
  const reset = () => state.set(fresh(state().rev + 1));
  /** Counts machine moves: a create sent before one belongs to the old machine, though the draft keeps its rev and text. */
  let moves = 0;
  /** Points the draft at machine `id`: its folder, agent and workflow replace these, and a create on the way for the old machine no longer lands here. */
  const move = (id: string) =>
    batch(() => {
      moves += 1;
      creating.set(null);
      state.set({
        ...state(),
        machine: id,
        owner: id,
        dir: "",
        agent: null,
        model: null,
        level: null,
        levelAgent: null,
        levelModel: null,
        workflow: null,
        error: null,
        dirBusy: false,
      });
    });

  effect(() => {
    const cur = machine()?.id ?? null;
    if (!cur) return;
    const d = state();
    if (d.owner !== null && d.owner !== cur) move(cur);
  });

  effect(() => {
    const d = state();
    if (d.dir !== "") return;
    const id = machine()?.id ?? null;
    const recent = usedDirectories(machines(), id)[0];
    if (recent) state.set({ ...d, owner: id, dir: recent });
  });

  const busy = () => creating() === state().rev;

  /** Returns the chosen thinking level only when it belongs to `(agent, model)`. */
  const levelFor = (agent: string | null, model: string | null): string | null => {
    const d = state();
    if (!d.level || !agent) return null;
    return d.levelAgent === agent && d.levelModel === model ? d.level : null;
  };

  /** Sends `session.create` through `send`; once the session exists the draft starts over, and `current` says the user is still on this draft to be taken into it. A failure shows on the draft it came from while that draft still waits on its machine. */
  const create = async (
    text: string,
    attach: Attach[],
    catalog: Catalog | null,
    send: (machine: string, req: Create) => Promise<Created>,
    agentCatalog?: (machine: string, agent: string) => AgentCatalog | null,
  ) => {
    const d = state();
    const target = machine();
    if (!target) throw new Error("no online machine");
    if (!catalog || catalog.machine !== target.id) throw new Error("catalog not ready for target machine");
    const agent = pickAgent(agentChoices(catalog.agents), d.agent, d.model);
    const levels = agent && agentCatalog ? cachedLevelsFor(agentCatalog(target.id, agent.agent), agent.model) : [];
    const ownedLevel = agent ? levelFor(agent.agent, agent.model) : null;
    const workflow = pickWorkflow(catalog.workflows, d.workflow);
    const req = createRequest({
      dir: d.dir,
      text,
      attach,
      goal: d.goal,
      swarm: d.swarm,
      agent: agent?.agent ?? null,
      model: agent?.model ?? null,
      level: pickLevel(levels, ownedLevel),
      workflow,
      permission: draftPermission(d.permission, catalog.agents.find((a) => a.decl.id === agent?.agent)?.caps),
    });
    if (!req) throw new Error("incomplete create request");
    creating.set(d.rev);
    state.set({ ...d, error: null, dirBusy: false });
    const sent = moves;
    const waiting = () => moves === sent && state().rev === d.rev && creating() === d.rev;
    try {
      const created = await send(target.id, req);
      const current = drafting() && waiting();
      if (current) reset();
      return { ...created, machine: target.id, current, moved: moves !== sent };
    } catch (e) {
      console.error(`app: session.create failed on ${target.id}: ${e}`);
      if (waiting()) {
        const failure = e instanceof Failed ? e.failure : null;
        const said = classifyCreateError(failure?.kind ?? null, failure?.message ?? null);
        state.set({ ...state(), error: refusedRole(failure, catalog.agents) ?? ("raw" in said ? said.raw : t(said.key)), dirBusy: failure?.kind === "dir_busy" });
      }
      throw e;
    } finally {
      if (moves === sent && creating() === d.rev) creating.set(null);
    }
  };

  return {
    current: () => state(),
    machine,
    busy,
    levelFor,
    /** The draft can be sent once its machine's catalog is in and it has a folder. */
    ready: (catalog: Catalog | null) => {
      const target = machine();
      return target !== null && catalog?.machine === target.id && state().dir.trim().length > 0 && !busy();
    },
    reset,
    /** Points the draft at `dir` on `at`: New from an open session starts in its folder. */
    seed: (at: string, dir: string) => state.set({ ...state(), machine: at, owner: at, dir }),
    choose: move,
    edit: (change: Partial<Pick<Draft, "dir" | "swarm" | "agent" | "model" | "level" | "levelAgent" | "levelModel" | "workflow" | "permission">>) => {
      const prev = state();
      const targetChanged = change.agent !== undefined || change.model !== undefined;
      const nextAgent = change.agent !== undefined ? change.agent : prev.agent;
      const nextModel = change.model !== undefined ? change.model : prev.model;
      const resetLevel =
        change.level === undefined &&
        targetChanged &&
        prev.level !== null &&
        (nextAgent !== prev.levelAgent || nextModel !== prev.levelModel);
      const cleared = change.level === null;
      state.set({
        ...prev,
        owner: owner(),
        ...change,
        ...(resetLevel || cleared ? { level: null, levelAgent: null, levelModel: null } : null),
        error: null,
        dirBusy: false,
      });
    },
    goal: (on: boolean) => state.set({ ...state(), goal: on }),
    create,
  };
}

/** Starts the draft after the open session or draft, in `place` when given; `keep` hands it the open draft's attachments while both are on one machine. */
export function nextDraft(draft: ReturnType<typeof newDraft>, state: Pick<ComposerState, "renew">, place: { machine: string; dir: string } | null, keep: boolean): void {
  batch(() => {
    const from = keep ? { key: `new:${draft.current().rev}`, machine: draft.machine()?.id ?? null } : null;
    draft.reset();
    if (place) draft.seed(place.machine, place.dir);
    state.renew(`new:${draft.current().rev}`, from);
  });
}
