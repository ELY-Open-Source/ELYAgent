import { effect, signal, untracked } from "nsh";
import { t } from "nsh/i18n";
import type { machineCatalogs } from "../net/catalog";
import { Failed, type Core } from "../net/core";
import { failureText, filesTargetKey, type FilesTarget } from "../panel/files";
import { fitTurns, type FollowupPick } from "../panel/followup";
import { FRAME } from "../composer/Attachments";
import type { ComposerState } from "../composer/state";
import { CONTINUE } from "../flow/model";
import type { AgentChange } from "../protocol/AgentChange";
import type { Attach } from "../protocol/Attach";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import type { GitAction } from "../protocol/GitAction";
import type { GoalLimit } from "../protocol/GoalLimit";
import type { Permission } from "../protocol/Permission";
import type { QuestionAnswer } from "../protocol/QuestionAnswer";
import type { QueueAction } from "../protocol/QueueAction";
import type { SkillEntry } from "../protocol/SkillEntry";
import type { SkillSwitch } from "../protocol/SkillSwitch";
import type { McpCheck } from "../protocol/McpCheck";
import type { McpSave } from "../protocol/McpSave";
import type { WorkflowSave } from "../protocol/WorkflowSave";
import type { Update } from "../protocol/Update";
import type { ThreadSelection } from "../tree/model";
import { refusedRole } from "./model";

type ContinueLocks = Pick<ComposerState, "sending" | "pendingConfig" | "pendingGoal" | "pendingSwarm" | "beginSending" | "endSending">;
type MachineCatalogs = ReturnType<typeof machineCatalogs>;

export type SessionActionsDeps = {
  selected: () => ThreadSelection | null;
  coreFor: (machineId: string | null | undefined) => Core | null;
  onDraftGoal: (on: boolean) => void;
  listedAgents: MachineCatalogs["listedAgents"];
};

/** Encapsulates mid-session config/Goal/Swarm mutations and their per-session inline composer errors, each kept on its session until that session's next action. */
export function createSessionActions(deps: SessionActionsDeps) {
  const errors = signal<ReadonlyMap<string, { text: string; dirBusy: boolean }>>(new Map());

  const setError = (key: string, message: string, dirBusy: boolean) => {
    untracked(() => {
      const next = new Map(errors());
      next.set(key, { text: message, dirBusy });
      errors.set(next);
    });
  };

  const clearError = (key: string) => {
    untracked(() => {
      if (!errors().has(key)) return;
      const next = new Map(errors());
      next.delete(key);
      errors.set(next);
    });
  };

  /** One change of the selected session: clears its error, and a failure is logged, kept on that session as `said` puts it and thrown. */
  const change = async (method: string, said: (e: unknown, machine: string) => string, run: (core: Core, session: string) => Promise<unknown>) => {
    const current = deps.selected();
    if (!current) return;
    const key = filesTargetKey(current);
    clearError(key);
    try {
      const target = deps.coreFor(current.machine);
      if (!target) throw new Error("machine offline");
      await run(target, current.session);
    } catch (e) {
      console.error(`app: ${method} failed for ${key}: ${e}`);
      setError(key, said(e, current.machine), method === "session.send" && e instanceof Failed && e.failure.kind === "dir_busy");
      throw e;
    }
  };

  const send = async (text: string, attach: Attach[]) => {
    if (!deps.selected()) throw new Error("no session selected");
    await change("session.send", (e) => t("composer.error.send_failed", { reason: failureText(e) }), (core, session) => core.call("session.send", attach.length ? { session, text, attach } : { session, text }));
  };
  const updateConfig = (model: string | null, level: string | null) => change("session.config", () => t("composer.error.config_failed"), (core, session) => core.call("session.config", { session, model, level }));
  const updatePermission = (permission: Permission) => change("session.config permission", () => t("composer.error.permission_failed"), (core, session) => core.call("session.config", { session, permission }));
  const switchGoal = async (on: boolean, replace?: boolean, limit?: GoalLimit) => {
    if (!deps.selected()) return deps.onDraftGoal(on);
    await change("session.goal", () => t("composer.error.goal_failed"), (core, session) => core.call("session.goal", { session, on, ...(replace ? { replace: true } : {}), ...(limit ? { limit } : {}) }));
  };
  const switchSwarm = (workflow: string | null) =>
    change(
      "session.swarm",
      (e, machine) => {
        const failure = e instanceof Failed ? e.failure : null;
        return refusedRole(failure, deps.listedAgents(machine)) ?? t(failure?.kind === "running" ? "composer.error.swarm_busy" : "composer.error.swarm_failed");
      },
      (core, session) => core.call("session.swarm", { session, workflow }),
    );

  return {
    error: () => errors().get(filesTargetKey(deps.selected()))?.text ?? null,
    /** Whether the selected session's last send failed because another session runs in its folder (A84). */
    dirBusy: () => errors().get(filesTargetKey(deps.selected()))?.dirBusy === true,
    send,
    updateConfig,
    updatePermission,
    switchGoal,
    switchSwarm,
  };
}

/** Lists the agents of the machine a page shows when none are known: once per machine shown and connection, so a failure is not asked again and again. */
export function listAgentsOf(machineId: () => string | null, online: (id: string) => boolean, catalogs: MachineCatalogs) {
  let asked: string | null = null;
  effect(() => {
    const id = machineId();
    if (id === null || !online(id)) return void (asked = null);
    if (asked === id || catalogs.listedAgents(id) !== null) return;
    asked = id;
    untracked(() => catalogs.fetchAgents(id)).catch((e: unknown) => console.error(`app: agents.list for the skills page failed for ${id}: ${e}`));
  });
}

/** Shared Core RPC adapters for follow-ups, files, agents, and workflows across machines. */
export function createMachineRpc(coreFor: (machineId: string | null | undefined) => Core | null, catalogs: MachineCatalogs) {
  const requireCore = (machine: string) => {
    const core = coreFor(machine);
    if (!core) throw new Error("machine offline");
    return core;
  };
  /** Skills switches in flight per machine: lists wait for them, and read again when the last one settles. */
  const skillsFlying = signal<ReadonlyMap<string, number>>(new Map());
  const skillsMark = (machineId: string, by: number) => skillsFlying.set(new Map(skillsFlying()).set(machineId, (skillsFlying().get(machineId) ?? 0) + by));
  /** Why the last switch of a skill name on a machine failed, by `machine\nagent\nname`; its next switch clears it. */
  const skillsFailed = signal<ReadonlyMap<string, string>>(new Map());
  /** How often each machine left, so a switch sent before says nothing of another machine of that id. */
  const skillsLeft = new Map<string, number>();
  const skillsFail = (key: string, why: string | null) => {
    const next = new Map(skillsFailed());
    if (why === null) next.delete(key);
    else next.set(key, why);
    skillsFailed.set(next);
  };
  /** The workflows as they are after a change, or why they could not be listed again. */
  const listedAfter = async (machineId: string, change: string) => {
    try {
      return { workflows: await catalogs.fetchWorkflows(machineId) };
    } catch (e) {
      console.error(`app: workflows.list after ${change} failed for ${machineId}: ${e}`);
      return { workflows: null, listError: e };
    }
  };
  /** Every page of `skills.list` from `agent`'s skills folders for `folder` (every folder with a session when none). */
  const everySkill = async (machineId: string, agent: string, folder: string | null): Promise<SkillEntry[]> => {
    const all: SkillEntry[] = [];
    let after: string | undefined;
    for (;;) {
      if (after !== undefined && (skillsFlying().get(machineId) ?? 0) > 0) throw new Error("skills.list stopped: a skills switch is in flight");
      const page = await requireCore(machineId).call("skills.list", { agent, ...(folder ? { folder } : {}), ...(after ? { after } : {}) });
      all.push(...page.skills);
      if (!page.more || !page.skills.length) return all;
      after = page.skills[page.skills.length - 1].path;
    }
  };
  return {
    askFollowup: (target: FilesTarget, question: string, earlier: FollowupTurn[], pick: FollowupPick) =>
      Promise.resolve().then(() => {
        const params = { session: target.session, question, ...(pick.model ? { model: pick.model } : {}), ...(pick.level ? { level: pick.level } : {}) };
        return requireCore(target.machine).call("followup.ask", { ...params, earlier: fitTurns(params, earlier, FRAME) });
      }),
    listFiles: (target: FilesTarget, folder: string | null) =>
      Promise.resolve().then(() => requireCore(target.machine).call("files.tree", folder === null ? { session: target.session } : { session: target.session, path: folder })),
    findFiles: (target: FilesTarget, query: string) => Promise.resolve().then(() => requireCore(target.machine).call("files.find", { session: target.session, query })),
    readFile: (target: FilesTarget, path: string) =>
      Promise.resolve().then(() => requireCore(target.machine).call("files.read", { session: target.session, path })),
    diffFiles: (target: FilesTarget) => Promise.resolve().then(() => requireCore(target.machine).call("files.diff", { session: target.session })),
    queue: (target: FilesTarget, id: string, action: QueueAction) =>
      Promise.resolve().then(() => requireCore(target.machine).call("session.queue", { session: target.session, id, action })),
    permit: (target: FilesTarget, id: string, option: string, answers?: QuestionAnswer[]) =>
      Promise.resolve().then(() => requireCore(target.machine).call("session.permit", { session: target.session, id, option, ...(answers ? { answers } : {}) })),
    rewind: (target: FilesTarget, turn?: number) =>
      Promise.resolve().then(() => requireCore(target.machine).call("session.rewind", turn === undefined ? { session: target.session } : { session: target.session, turn })),
    update: (target: FilesTarget, change: Omit<Update, "session">) =>
      Promise.resolve().then(() => requireCore(target.machine).call("session.update", { session: target.session, ...change })),
    git: (target: FilesTarget, action: GitAction) => Promise.resolve().then(() => requireCore(target.machine).call("session.git", { session: target.session, action })),
    turnDiff: (target: FilesTarget, turn: number) => Promise.resolve().then(() => requireCore(target.machine).call("files.diff", { session: target.session, turn })),
    /** The enabled, usable skills of `agent` for `folder` (the user's only when none), a folder's before the user's of the same name. */
    listSkills: async (machineId: string, agent: string, folder: string | null): Promise<SkillEntry[]> => {
      const all = await everySkill(machineId, agent, folder);
      const seen = new Set<string>();
      return all.filter((s) => s.enabled && !s.problem && (folder ? true : !s.folder) && !seen.has(s.name) && seen.add(s.name));
    },
    /** Every skill of `agent` the settings page shows: the user's and those of each folder with a session. */
    listAllSkills: (machineId: string, agent: string) => everySkill(machineId, agent, null),
    switchSkill: async (machineId: string, change: SkillSwitch) => {
      const key = `${machineId}\n${change.agent}\n${change.name}`;
      const left = skillsLeft.get(machineId);
      skillsMark(machineId, 1);
      skillsFail(key, null);
      try {
        await requireCore(machineId).call("skills.update", change);
      } catch (e) {
        if (skillsLeft.get(machineId) === left) skillsFail(key, failureText(e));
        throw e;
      } finally {
        skillsMark(machineId, -1);
      }
    },
    skillsSwitching: (machineId: string) => (skillsFlying().get(machineId) ?? 0) > 0,
    /** Forgets why switches failed on a machine that left. */
    dropMachine: (machineId: string) => {
      skillsLeft.set(machineId, (skillsLeft.get(machineId) ?? 0) + 1);
      skillsFailed.set(new Map([...skillsFailed()].filter(([key]) => !key.startsWith(`${machineId}\n`))));
    },
    skillsFailure: (machineId: string, agent: string, name: string) => skillsFailed().get(`${machineId}\n${agent}\n${name}`) ?? null,
    listAgents: (machineId: string, catalogId?: string, refresh = false) =>
      catalogId ? catalogs.fetchAgentCatalog(machineId, catalogId, refresh) : catalogs.fetchAgents(machineId, refresh),
    loginAgent: (machineId: string, agentId: string, method: string) => catalogs.fetchAgentCatalog(machineId, agentId, true, method),
    /** Applies the change, then lists the agents unless more changes follow (`relist` false). */
    updateAgent: async (machineId: string, change: AgentChange, relist = true) => {
      const core = requireCore(machineId);
      await catalogs.changeAgents(machineId, () => core.call("agents.update", change));
      if (change.op === "remove") catalogs.clearAgentCatalog(machineId, change.id);
      if (!relist) return undefined;
      try {
        return await catalogs.fetchAgents(machineId);
      } catch (e) {
        console.error(`app: agents.list after update failed for ${machineId}: ${e}`);
        return undefined;
      }
    },
    saveWorkflow: async (machineId: string, req: WorkflowSave) => {
      const core = requireCore(machineId);
      await catalogs.changeWorkflows(machineId, () => core.call("workflows.save", req));
      return listedAfter(machineId, "save");
    },
    listMcp: (machineId: string) => requireCore(machineId).call("mcp.list"),
    saveMcp: (machineId: string, req: McpSave) => requireCore(machineId).call("mcp.save", req),
    checkMcp: (machineId: string, req: McpCheck) => requireCore(machineId).call("mcp.check", req),
    deleteWorkflow: async (machineId: string, name: string) => {
      const core = requireCore(machineId);
      await catalogs.changeWorkflows(machineId, () => core.call("workflows.delete", { name }));
      return listedAfter(machineId, "delete");
    },
  };
}

/** Continue on the selected session: allowed online with no send, Continue or change of it on its way, and sent as a message is, so its failure shows on the session. */
export function createContinue(deps: { selected: () => ThreadSelection | null; online: () => boolean; state: ContinueLocks; send: (text: string, attach: Attach[]) => Promise<unknown> }) {
  const { selected, state } = deps;
  const canContinue = () => {
    const current = selected();
    if (!current || !deps.online()) return false;
    const key = filesTargetKey(current);
    return ![state.sending, state.pendingConfig, state.pendingGoal, state.pendingSwarm].some((held) => held().has(key));
  };
  const resume = () => {
    const current = selected();
    if (!current || !canContinue()) return;
    const key = filesTargetKey(current);
    const tok = state.beginSending(key);
    void deps
      .send(CONTINUE, [])
      .catch((e) => console.error(`app: sending Continue to ${current.session} failed: ${e}`))
      .finally(() => state.endSending(key, tok));
  };
  return { canContinue, resume };
}
