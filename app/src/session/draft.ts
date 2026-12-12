import { batch, effect, signal } from "nsh";
import { t } from "nsh/i18n";
import { agentChoices, pickAgent, pickWorkflow } from "../composer/model";
import type { Catalog } from "../net/catalog";
import { Failed } from "../net/core";
import type { Create } from "../protocol/Create";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import { classifyCreateError, createRequest, pickMachine, usedDirectories } from "./model";

export type Draft = {
  machine: string | null;
  /** Machine id that owns `dir`, `agent`, `model`, `workflow`; preserved across all-offline dips so a fallback machine never inherits stale values. */
  owner: string | null;
  dir: string;
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  workflow: string | null;
  /** Why the last send failed, until the next send or a change of machine, folder, agent or workflow. */
  error: string | null;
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
  workflow: null,
  error: null,
  rev,
});

/** The new session being written; `rev` numbers each draft so a create reply for an earlier one never lands on a later one. `drafting` is false while another session is open. */
export function newDraft(machines: () => readonly MachineSessions[], drafting: () => boolean) {
  const state = signal<Draft>(fresh(0));
  const creating = signal<number | null>(null);
  const machine = () => pickMachine(machines(), state().machine);
  const owner = () => machine()?.id ?? state().owner;
  const reset = () => state.set(fresh(state().rev + 1));
  /** Points the draft at machine `id`: its folder, agent and workflow replace these, and a create on the way for the old machine no longer lands here. */
  const move = (id: string) =>
    batch(() => {
      creating.set(null);
      state.set({ ...state(), machine: id, owner: id, dir: "", agent: null, model: null, workflow: null, error: null });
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

  /** Sends `session.create` through `send`; once the session exists the draft starts over, and `current` says the user is still on this draft to be taken into it. A failure shows on the draft it came from while that draft still waits on its machine. */
  const create = async (text: string, catalog: Catalog | null, send: (machine: string, req: Create) => Promise<Created>) => {
    const d = state();
    const target = machine();
    if (!target) throw new Error("no online machine");
    if (!catalog || catalog.machine !== target.id) throw new Error("catalog not ready for target machine");
    const agent = pickAgent(agentChoices(catalog.agents), d.agent, d.model);
    const req = createRequest({
      dir: d.dir,
      text,
      goal: d.goal,
      swarm: d.swarm,
      agent: agent?.agent ?? null,
      model: agent?.model ?? null,
      workflow: pickWorkflow(catalog.workflows, d.workflow),
    });
    if (!req) throw new Error("incomplete create request");
    creating.set(d.rev);
    state.set({ ...d, error: null });
    const waiting = () => state().rev === d.rev && creating() === d.rev;
    try {
      const created = await send(target.id, req);
      const current = drafting() && waiting();
      if (current) reset();
      return { ...created, machine: target.id, current };
    } catch (e) {
      console.error(`app: session.create failed on ${target.id}: ${e}`);
      if (waiting()) {
        const failure = e instanceof Failed ? e.failure : null;
        const said = classifyCreateError(failure?.kind ?? null, failure?.message ?? null);
        state.set({ ...state(), error: "raw" in said ? said.raw : t(said.key) });
      }
      throw e;
    } finally {
      if (creating() === d.rev) creating.set(null);
    }
  };

  return {
    current: () => state(),
    machine,
    busy,
    /** The draft can be sent once its machine's catalog is in and it has a folder. */
    ready: (catalog: Catalog | null) => {
      const target = machine();
      return target !== null && catalog?.machine === target.id && state().dir.trim().length > 0 && !busy();
    },
    reset,
    /** Points the draft at `dir` on `at`: New from an open session starts in its folder. */
    seed: (at: string, dir: string) => state.set({ ...state(), machine: at, owner: at, dir }),
    choose: move,
    edit: (change: Partial<Pick<Draft, "dir" | "swarm" | "agent" | "model" | "workflow">>) => state.set({ ...state(), owner: owner(), ...change, error: null }),
    goal: (on: boolean) => state.set({ ...state(), goal: on }),
    create,
  };
}
