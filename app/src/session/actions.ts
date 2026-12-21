import { signal, untracked } from "nsh";
import { t } from "nsh/i18n";
import type { machineCatalogs } from "../net/catalog";
import { Failed, type Core } from "../net/core";
import type { FilesTarget } from "../panel/files";
import { fitTurns, type FollowupPick, type FollowupTarget } from "../panel/followup";
import { FRAME } from "../composer/Attachments";
import type { AgentChange } from "../protocol/AgentChange";
import type { Attach } from "../protocol/Attach";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import type { GitAction } from "../protocol/GitAction";
import type { GoalLimit } from "../protocol/GoalLimit";
import type { Permission } from "../protocol/Permission";
import type { QueueAction } from "../protocol/QueueAction";
import type { SkillEntry } from "../protocol/SkillEntry";
import type { SkillSwitch } from "../protocol/SkillSwitch";
import type { McpCheck } from "../protocol/McpCheck";
import type { McpSave } from "../protocol/McpSave";
import type { WorkflowSave } from "../protocol/WorkflowSave";
import type { Update } from "../protocol/Update";
import type { ThreadSelection } from "../tree/model";

type MachineCatalogs = ReturnType<typeof machineCatalogs>;

export const sessionErrorKey = (sel: ThreadSelection | null): string | null => (sel ? `${sel.machine}:${sel.session}` : null);

export type SessionActionsDeps = {
  selected: () => ThreadSelection | null;
  coreFor: (machineId: string | null | undefined) => Core | null;
  onDraftGoal: (on: boolean) => void;
};

/** Encapsulates mid-session config/Goal/Swarm mutations and their per-session inline composer errors, each kept on its session until that session's next action. */
export function createSessionActions(deps: SessionActionsDeps) {
  const errors = signal<ReadonlyMap<string, { text: string; dirBusy: boolean }>>(new Map());

  const setError = (key: string, message: string, dirBusy = false) => {
    untracked(() => {
      const next = new Map(errors());
      next.set(key, { text: message, dirBusy });
      errors.set(next);
    });
  };

  const clearError = (key: string | null) => {
    if (!key) return;
    untracked(() => {
      if (!errors().has(key)) return;
      const next = new Map(errors());
      next.delete(key);
      errors.set(next);
    });
  };

  const send = async (text: string, attach: Attach[]) => {
    const current = deps.selected();
    if (!current) throw new Error("no session selected");
    const key = sessionErrorKey(current)!;
    clearError(key);
    try {
      const target = deps.coreFor(current.machine);
      if (!target) throw new Error(`machine ${current.machine} offline`);
      await target.call("session.send", attach.length ? { session: current.session, text, attach } : { session: current.session, text });
    } catch (e) {
      console.error(`app: session.send failed for ${key}: ${e}`);
      setError(key, t("composer.error.send_failed", { reason: e instanceof Failed ? e.failure.message : String(e) }), e instanceof Failed && e.failure.kind === "dir_busy");
      throw e;
    }
  };

  const updateConfig = async (model: string | null, level: string | null) => {
    const current = deps.selected();
    if (!current) return;
    const key = sessionErrorKey(current)!;
    clearError(key);
    const target = deps.coreFor(current.machine);
    if (!target) {
      setError(key, t("composer.error.config_failed"));
      throw new Error("machine offline");
    }
    try {
      await target.call("session.config", { session: current.session, model, level });
    } catch (e) {
      console.error(`app: session.config failed for ${key}: ${e}`);
      setError(key, t("composer.error.config_failed"));
      throw e;
    }
  };

  const updatePermission = async (permission: Permission) => {
    const current = deps.selected();
    if (!current) return;
    const key = sessionErrorKey(current)!;
    clearError(key);
    const target = deps.coreFor(current.machine);
    if (!target) {
      setError(key, t("composer.error.permission_failed"));
      throw new Error("machine offline");
    }
    try {
      await target.call("session.config", { session: current.session, permission });
    } catch (e) {
      console.error(`app: session.config permission failed for ${key}: ${e}`);
      setError(key, t("composer.error.permission_failed"));
      throw e;
    }
  };

  const switchGoal = async (on: boolean, replace?: boolean, limit?: GoalLimit) => {
    const current = deps.selected();
    if (!current) {
      deps.onDraftGoal(on);
      return;
    }
    const key = sessionErrorKey(current)!;
    clearError(key);
    const target = deps.coreFor(current.machine);
    if (!target) {
      setError(key, t("composer.error.goal_failed"));
      throw new Error("machine offline");
    }
    try {
      await target.call("session.goal", { session: current.session, on, ...(replace ? { replace: true } : {}), ...(limit ? { limit } : {}) });
    } catch (e) {
      console.error(`app: session.goal failed for ${key}: ${e}`);
      setError(key, t("composer.error.goal_failed"));
      throw e;
    }
  };

  const switchSwarm = async (workflow: string | null) => {
    const current = deps.selected();
    if (!current) return;
    const key = sessionErrorKey(current)!;
    clearError(key);
    const target = deps.coreFor(current.machine);
    if (!target) {
      setError(key, t("composer.error.swarm_failed"));
      throw new Error("machine offline");
    }
    try {
      await target.call("session.swarm", { session: current.session, workflow });
    } catch (e) {
      console.error(`app: session.swarm failed for ${key}: ${e}`);
      const msgKey = e instanceof Failed && e.failure.kind === "running" ? "composer.error.swarm_busy" : "composer.error.swarm_failed";
      setError(key, t(msgKey));
      throw e;
    }
  };

  return {
    error: () => {
      const key = sessionErrorKey(deps.selected());
      return key ? (errors().get(key)?.text ?? null) : null;
    },
    /** Whether the selected session's last send failed because another session runs in its folder (A84). */
    dirBusy: () => {
      const key = sessionErrorKey(deps.selected());
      return key ? errors().get(key)?.dirBusy === true : false;
    },
    clearError,
    send,
    updateConfig,
    updatePermission,
    switchGoal,
    switchSwarm,
  };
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
  const skillsFail = (key: string, why: string | null) => {
    const next = new Map(skillsFailed());
    if (why === null) next.delete(key);
    else next.set(key, why);
    skillsFailed.set(next);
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
    askFollowup: (target: FollowupTarget, question: string, earlier: FollowupTurn[], pick: FollowupPick) =>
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
    permit: (target: FilesTarget, id: string, option: string) =>
      Promise.resolve().then(() => requireCore(target.machine).call("session.permit", { session: target.session, id, option })),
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
      skillsMark(machineId, 1);
      skillsFail(key, null);
      try {
        await requireCore(machineId).call("skills.update", change);
      } catch (e) {
        skillsFail(key, e instanceof Failed ? e.failure.message : String(e));
        throw e;
      } finally {
        skillsMark(machineId, -1);
      }
    },
    skillsSwitching: (machineId: string) => (skillsFlying().get(machineId) ?? 0) > 0,
    skillsFailure: (machineId: string, agent: string, name: string) => skillsFailed().get(`${machineId}\n${agent}\n${name}`) ?? null,
    listAgents: (machineId: string, catalogId?: string, refresh = false) =>
      catalogId ? catalogs.fetchAgentCatalog(machineId, catalogId, refresh) : catalogs.fetchAgents(machineId, refresh),
    loginAgent: (machineId: string, agentId: string, method: string) => catalogs.fetchAgentCatalog(machineId, agentId, true, method),
    updateAgent: async (machineId: string, change: AgentChange) => {
      await requireCore(machineId).call("agents.update", change);
      if (change.op === "remove") catalogs.clearAgentCatalog(machineId, change.id);
      try {
        return await catalogs.fetchAgents(machineId, { fresh: true });
      } catch (e) {
        console.error(`app: agents.list after update failed for ${machineId}: ${e}`);
        return undefined;
      }
    },
    saveWorkflow: async (machineId: string, req: WorkflowSave) => {
      await requireCore(machineId).call("workflows.save", req);
      try {
        return { workflows: await catalogs.fetchWorkflows(machineId, true) };
      } catch (e) {
        console.error(`app: workflows.list after save failed for ${machineId}: ${e}`);
        return { workflows: null, listError: e };
      }
    },
    listMcp: (machineId: string) => requireCore(machineId).call("mcp.list"),
    saveMcp: (machineId: string, req: McpSave) => requireCore(machineId).call("mcp.save", req),
    checkMcp: (machineId: string, req: McpCheck) => requireCore(machineId).call("mcp.check", req),
    deleteWorkflow: async (machineId: string, name: string) => {
      await requireCore(machineId).call("workflows.delete", { name });
      try {
        return { workflows: await catalogs.fetchWorkflows(machineId, true) };
      } catch (e) {
        console.error(`app: workflows.list after delete failed for ${machineId}: ${e}`);
        return { workflows: null, listError: e };
      }
    },
  };
}
