import { cleanup, computed, effect, signal, untracked, type InputRef, type JSX } from "nsh";
import type { SendKey } from "../commands/shortcuts";
import type { machineCatalogs } from "../net/catalog";
import type { Core, ThreadView } from "../net/core";
import type { Attach } from "../protocol/Attach";
import type { Dirs } from "../protocol/Dirs";
import type { Session } from "../protocol/Session";
import { CONTINUE } from "../flow/model";
import { filesTargetKey } from "../panel/files";
import type { createMachineRpc, createSessionActions } from "../session/actions";
import type { newDraft } from "../session/draft";
import { NewSession } from "../session/NewSession";
import type { MachineSessions, ThreadSelection } from "../tree/model";
import { Approval, answers as answerLog, asksFrom, type Ask } from "./Approval";
import { Composer } from "./Composer";
import type { ComposerState } from "./state";
import { agentChoices, cachedLevelsFor, pickAgent, recentOffer } from "./model";
import { busyRun } from "../automations/model";

export type SessionComposerDeps = {
  desktop: boolean;
  selected: () => ThreadSelection | null;
  session: () => Session | null;
  mainView: () => ThreadView | null;
  mainMachine: () => string | null;
  isDraft: () => boolean;
  isWorker: () => boolean;
  /** Another page stands over the session. */
  covered: () => boolean;
  /** Whether Core pushes the selected thread now. */
  watched: () => boolean;
  online: () => boolean;
  activeMachineId: () => string | null;
  machines: () => readonly MachineSessions[];
  coreFor: (machine: string | null | undefined) => Core | null;
  catalogs: ReturnType<typeof machineCatalogs>;
  rpc: ReturnType<typeof createMachineRpc>;
  actions: ReturnType<typeof createSessionActions>;
  draft: ReturnType<typeof newDraft>;
  state: ComposerState;
  inputRef: (next: InputRef | undefined) => void;
  listDirs: (path: string | null) => Promise<Dirs>;
  refreshMachines: () => void;
  onSend: (text: string, attach: Attach[]) => Promise<unknown>;
  onStop: () => Promise<unknown>;
  onWorkerBack: () => void;
  sendKey: () => SendKey | null;
  onOpen: (selection: ThreadSelection) => void;
};

/** The input card for the selected session or the new-session draft, with its pending permission requests. */
export function createSessionComposer(deps: SessionComposerDeps): (compact?: () => boolean, height?: () => number) => JSX.Element {
  const { selected, session, draft, catalogs, rpc, actions, online } = deps;
  const answers = answerLog();
  /** The agent the prompt goes to: the session's, or the draft's pick. */
  const sentAgent = () => {
    if (selected()) return session()?.agent ?? null;
    const cur = draft.current();
    return pickAgent(agentChoices(catalogs.agents()), cur.agent, cur.model)?.agent ?? null;
  };
  const asks = computed<Ask[]>(() => {
    const ids = session()?.permits ?? [];
    const sel = selected();
    if (!ids.length || !sel) return [];
    const main = deps.mainView();
    const same = main && deps.mainMachine() === sel.machine && main.session === sel.session;
    return asksFrom(ids, same ? main.events() : []);
  });
  effect(() => {
    const sel = selected();
    const main = deps.mainView();
    if (!sel || !main || main.complete() || !asks().some((a) => a.request === null)) return;
    void deps.coreFor(sel.machine)?.older(main);
  });
  if (deps.desktop) {
    // A request that came while a Worker is watched is not in the main thread yet: watch the main thread to load it.
    effect(() => {
      if (deps.isWorker() && deps.watched() && asks().some((a) => a.request === null)) untracked(deps.onWorkerBack);
    });
  }

  /** The session whose slash commands are offered: the open one, or for a new one the agent's recent. */
  const offering = computed(() => {
    const machine = selected()?.machine ?? draft.machine()?.id;
    const from = selected() ? session() : recentOffer(deps.machines().find((m) => m.machine.id === machine)?.sessions ?? [], sentAgent(), draft.current().dir);
    return { core: deps.coreFor(machine), from };
  });
  // Read once as it becomes the one, as it changes and as its Core is back, which lists every session anew; after a read of the same table from another, which may have brought none.
  let tried: Session | null = null;
  effect(() => {
    const { core, from } = offering();
    if (!core || !from) return void (tried = null);
    if (core.readingCommands(from) || from === tried) return;
    tried = from;
    untracked(() => void core.readCommands(from));
  });

  /** The branch checked out in the open session's folder, read as it opens and as each of its turns starts and ends. */
  const branch = signal<{ at: string; name: string | null } | null>(null);
  const branchOf = computed(() => {
    const sel = selected();
    return sel && session()?.base != null && online() ? `${filesTargetKey(sel)}\n${session()!.status}` : null;
  });
  effect(() => {
    if (branchOf() === null) return;
    const sel = untracked(selected)!;
    let live = true;
    cleanup(() => (live = false));
    rpc.git(sel, { kind: "status" }).then(
      (s) => void (live && branch.set({ at: filesTargetKey(sel), name: s?.branch ?? null })),
      (e) => console.warn(`composer: reading the branch of ${sel.session} failed: ${e}`),
    );
  });

  return (compact, height) => (
    <Composer
      sessionKey={() => {
        const cur = selected();
        return cur ? `${cur.machine}:${cur.session}` : `new:${draft.current().rev}`;
      }}
      state={deps.state}
      sendKey={deps.sendKey}
      compact={compact}
      locked={() => selected() !== null}
      status={() => (selected() ? (session()?.status ?? null) : null)}
      turnAt={() => (selected() ? (session()?.active ?? null) : null)}
      retrying={() => Boolean(selected() && session()?.retry_at !== undefined)}
      goal={() => (selected() ? (session()?.goal ?? false) : draft.current().goal)}
      goalLimit={() => session()?.limit ?? null}
      swarm={() => (selected() ? session()?.workflow != null : draft.current().swarm)}
      agent={() => (selected() ? (session()?.agent ?? null) : draft.current().agent)}
      model={() => (selected() ? (session()?.model ?? null) : draft.current().model)}
      level={(agent, model) => (selected() ? (session()?.level ?? null) : draft.levelFor(agent ?? null, model ?? null))}
      levels={(agent, model) => cachedLevelsFor(catalogs.agentCatalog(deps.activeMachineId(), agent), model)}
      workflow={() => (selected() ? (session()?.workflow ?? null) : draft.current().workflow)}
      agents={catalogs.agents}
      workflows={catalogs.workflows}
      online={online}
      canSubmit={() => selected() !== null || draft.ready(catalogs.catalog())}
      onSend={deps.onSend}
      commands={() => {
        const { core, from } = offering();
        return from ? (core?.commands(from) ?? []) : [];
      }}
      skills={{
        source: () => {
          const cur = selected();
          const machine = cur?.machine ?? draft.machine()?.id ?? "";
          const agent = sentAgent();
          if (agent === null || (machine && (!deps.machines().some((m) => m.machine.id === machine && m.machine.online) || rpc.skillsSwitching(machine)))) return null;
          return `${machine}\n${agent}\n${cur ? (session()?.dir ?? "") : draft.current().dir}`;
        },
        list: () => {
          const cur = selected();
          const machine = cur?.machine ?? draft.machine()?.id;
          const agent = sentAgent();
          if (!machine || agent === null) return Promise.reject(new Error("no machine or agent for the skills list"));
          return rpc.listSkills(machine, agent, cur ? (session()?.dir ?? null) : draft.current().dir || null);
        },
      }}
      place={() => (selected() && session() ? { dir: session()!.dir, local: selected()!.machine === "local" } : null)}
      branch={() => (selected() && branch()?.at === filesTargetKey(selected()) ? branch()!.name : null)}
      sent={() => {
        const sel = selected();
        const main = deps.mainView();
        if (!sel || !main || deps.mainMachine() !== sel.machine || main.session !== sel.session) return [];
        const said = main.events().flatMap((e) => (e.type === "user" && e.text && e.text !== CONTINUE ? [{ seq: e.seq, text: e.text }] : []));
        return said.filter((m, i) => m.text !== said[i + 1]?.text);
      }}
      context={() => (selected() ? (session()?.context ?? null) : null)}
      files={(query) => {
        const cur = selected();
        return cur ? rpc.findFiles({ machine: cur.machine, session: cur.session }, query) : Promise.reject(new Error("no session selected"));
      }}
      onStop={deps.onStop}
      onGoal={actions.switchGoal}
      onConfig={actions.updateConfig}
      permission={() => (selected() ? (session()?.permission ?? "auto") : draft.current().permission)}
      onPermission={(permission) => (selected() ? actions.updatePermission(permission) : draft.edit({ permission }))}
      queue={() => (selected() ? (session()?.queue ?? []) : [])}
      onQueue={(id, action) => {
        const sel = selected();
        return sel ? rpc.queue(sel, id, action) : Promise.reject(new Error("no session selected"));
      }}
      asking={() => asks().length > 0}
      height={height}
      approval={(room, compact, badges, stop, beside) => (
        <Approval
          alone={beside.alone}
          writing={beside.writing}
          covered={deps.covered}
          asks={asks}
          room={room}
          compact={compact}
          badges={badges}
          online={online}
          running={() => session()?.status === "running"}
          answered={(id) => answers.of(`${filesTargetKey(selected())}\n${id}`)}
          form={(id) => answers.form(`${filesTargetKey(selected())}\n${id}`)}
          onForm={(id, form) => answers.fill(`${filesTargetKey(selected())}\n${id}`, form)}
          onChoose={(id, option, given) => {
            const sel = selected();
            return sel ? answers.track(`${filesTargetKey(sel)}\n${id}`, () => rpc.permit(sel, id, option, given)) : Promise.reject(new Error("no session selected"));
          }}
          onStop={stop.halt}
          stopError={stop.error}
        />
      )}
      onSessionSwarm={actions.switchSwarm}
      onSwarm={(swarm) => draft.edit({ swarm })}
      onAgent={(agent, model) => draft.edit({ agent, model })}
      onLevel={(level, levelAgent, levelModel) => draft.edit({ level, levelAgent, levelModel })}
      onWorkflow={(workflow) => draft.edit({ workflow })}
      onRefresh={() => {
        const id = deps.activeMachineId();
        if (id) catalogs.reread(id);
      }}
      onRefreshAgents={() => {
        const id = deps.activeMachineId();
        if (id && catalogs.agentsIdle(id)) void catalogs.fetchAgents(id).catch((e) => console.error(`app: agents.list recovery failed for ${id}: ${e}`));
      }}
      canRecoverAgents={() => catalogs.agentsIdle(deps.activeMachineId())}
      onRefreshWorkflows={() => {
        const id = deps.activeMachineId();
        if (id && catalogs.workflowsFailed(id)) void catalogs.fetchWorkflows(id).catch((e) => console.error(`app: workflows.list recovery failed for ${id}: ${e}`));
      }}
      canRecoverWorkflows={() => catalogs.workflowsFailed(deps.activeMachineId())}
      lead={() =>
        deps.isDraft() ? (
          <NewSession
            machines={deps.machines}
            machine={() => draft.current().machine}
            dir={() => draft.current().dir}
            online={online}
            busy={draft.busy}
            onMachine={draft.choose}
            onDir={(dir) => draft.edit({ dir })}
            list={deps.listDirs}
            onRefreshMachines={deps.refreshMachines}
          />
        ) : null
      }
      error={() => (deps.isDraft() ? draft.current().error : actions.error())}
      busy={() => {
        const d = draft.current();
        const sel = selected();
        const at = deps.isDraft() ? (d.dirBusy && d.owner ? { machine: d.owner, dir: d.dir, except: null } : null) : actions.dirBusy() && sel && session() ? { machine: sel.machine, dir: session()!.dir, except: sel.session } : null;
        const core = at && deps.coreFor(at.machine);
        const run = at && core ? busyRun(core.sessions(), core.automations(), at.dir, at.except, core.automationsError() !== null) : null;
        return run && at ? { name: run.automation.name, open: () => deps.onOpen({ machine: at.machine, session: run.session.id, thread: "main" }) } : null;
      }}
      inputRef={deps.inputRef}
    />
  );
}
