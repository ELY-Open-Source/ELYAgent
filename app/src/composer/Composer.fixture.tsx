import { keymap, mount, platform, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Flow } from "../flow/Flow";
import { Failed, type Core } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Status } from "../protocol/Status";
import type { GoalLimit } from "../protocol/GoalLimit";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Workflow } from "../protocol/Workflow";
import { createSessionActions } from "../session/actions";
import type { ThreadSelection } from "../tree/model";
import { space } from "../ui/tokens";
import { Composer } from "./Composer";
import { createComposerState } from "./state";
import { cachedLevelsFor } from "./model";

const AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus", "sonnet"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
    catalog: { models: [{ id: "opus", name: "Opus 5.5" }, { id: "sonnet", name: "Sonnet 5.5" }], current: "opus", levels: [] },
  },
  {
    decl: { id: "codex", name: "Codex", detect: "codex", command: ["codex"] },
    builtin: true,
    found: { id: "codex", path: "/bin/codex", version: { Ok: "1.0" } },
    enabled: { on: false, models: ["gpt"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  },
  {
    decl: { id: "opencode", name: "OpenCode", detect: "opencode", command: ["opencode"] },
    builtin: true,
    found: { id: "opencode", path: "/bin/opencode", version: { Ok: "1.0" } },
    enabled: { on: true, models: [], manual: [] },
    checks: null,
    fit: "main_only",
    checking: false, login: false,
  },
];

const LONG_AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: Array.from({ length: 85 }, (_, i) => `m${i}`), manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  },
];

const WORKFLOWS: Workflow[] = [
  { name: "fast", roles: [], prompt: "", default: false, builtin: false },
  { name: "ely", roles: [], prompt: "", default: true, builtin: true },
];

const EVENTS: ThreadEvent[] = [
  { seq: 1, at: 0, type: "user", text: "Refactor payment callback" },
  { seq: 2, at: 0, type: "text", text: "Checking `src/pay/callback.rs` and tests." },
];

type Draft = { goal: boolean; swarm: boolean; agent: string | null; model: string | null; level: string | null; workflow: string | null; rev: number };
const freshDraft = (rev: number): Draft => ({ goal: false, swarm: false, agent: null, model: null, level: null, workflow: null, rev });

const CLAUDE_LEVELS: AgentCatalog = {
  models: [
    { id: "opus", name: "Opus" },
    { id: "sonnet", name: "Sonnet" },
  ],
  current: "opus",
  levels: [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" },
  ],
};

function Fixture() {
  const sessionKey = signal("s1");
  const locked = signal(false);
  const thread = signal("main");
  const status = signal<Status | null>(null);
  const retrying = signal(false);
  const draft = signal<Draft>(freshDraft(0));
  const cachedCatalogs = signal<Record<string, AgentCatalog>>({});
  const agents = signal<AgentInfo[]>(AGENTS);
  const workflowsList = signal<Workflow[]>(WORKFLOWS);
  const splitRefresh = signal(false);
  const canRecoverAgents = signal(false);
  const canRecoverWorkflows = signal(false);
  const agentRecoveries = signal(0);
  const workflowRecoveries = signal(0);
  const online = signal(true);
  const canSubmit = signal(true);
  const failSend = signal(false);
  const holdSend = signal(false);
  const failGoal = signal(false);
  const holdGoal = signal(false);
  const goalCalls = signal<string[]>([]);
  const goalLimit = signal<GoalLimit | null>(null);
  const failConfig = signal(false);
  const holdConfig = signal(false);
  const useActions = signal(false);
  const configError = signal<string | null>(null);
  const configCalls = signal<string[]>([]);
  const enableConfig = signal(false);
  const enableSwarm = signal(false);
  const holdSwarm = signal(false);
  const swarmCalls = signal<string[]>([]);
  const raceGoal = signal(false);
  const dropOnRefresh = signal(false);
  const refreshes = signal(0);
  const sent = signal("none");
  const continues = signal(0);
  const stops = signal(0);
  const composerState = createComposerState();
  let settleSend: ((ok: boolean) => void) | null = null;
  let settleConfig: ((ok: boolean) => void) | null = null;
  let settleGoal: ((ok: boolean) => void) | null = null;
  let settleSwarm: ((outcome: "ok" | "busy" | "fail") => void) | null = null;
  const machineId = signal("local");
  const machineOnline = signal<Record<string, boolean>>({ local: true, remote: true });
  const isOnline = () => online() && (machineOnline()[machineId()] ?? true);
  const activeKey = () => (machineId() === "local" ? sessionKey() : `${machineId()}:${sessionKey()}`);
  const canContinue = () =>
    isOnline() &&
    !composerState.sending().has(activeKey()) &&
    !composerState.pendingConfig().has(activeKey()) &&
    !composerState.pendingGoal().has(activeKey()) &&
    !composerState.pendingSwarm().has(activeKey());

  const selected = (): ThreadSelection | null => (locked() ? { machine: machineId(), session: sessionKey(), thread: thread() } : null);
  const applyConfigCall = async (m: string | null, l: string | null) => {
    if (holdConfig()) {
      await new Promise<void>((resolve, reject) => {
        settleConfig = (ok) => (ok ? resolve() : reject(new Error("held config rejected")));
      });
    }
    if (failConfig()) throw new Error("config rejected");
    configCalls.set([...configCalls(), `${m ?? "none"}/${l ?? "none"}`]);
    draft.set({ ...draft(), model: m, level: l });
  };
  const applyGoalCall = async (on: boolean, replace?: boolean) => {
    if (holdGoal()) {
      await new Promise<void>((resolve, reject) => {
        settleGoal = (ok) => (ok ? resolve() : reject(new Error("held goal rejected")));
      });
    }
    if (failGoal()) throw new Error("goal rejected");
    goalCalls.set([...goalCalls(), replace ? "replace" : on ? "on" : "off"]);
    draft.set({ ...draft(), goal: on });
    if (on && (status() === "done" || status() === "stuck")) status.set("waiting");
    if (retrying() && (!on || replace)) retrying.set(false);
  };
  const applySwarmCall = async (workflow: string | null) => {
    if (holdSwarm()) {
      await new Promise<void>((resolve, reject) => {
        settleSwarm = (outcome) => {
          if (outcome === "ok") resolve();
          else if (outcome === "busy") reject(new Failed({ kind: "running", message: "worker running" }));
          else reject(new Error("swarm rejected"));
        };
      });
    }
    swarmCalls.set([...swarmCalls(), workflow ?? "off"]);
    draft.set({ ...draft(), swarm: workflow !== null, workflow });
  };
  const fakeCore = {
    call: (method: string, params: { model?: string | null; level?: string | null; on?: boolean; replace?: boolean; workflow?: string | null }) => {
      if (method === "session.config") return applyConfigCall(params.model ?? null, params.level ?? null);
      if (method === "session.goal") return applyGoalCall(Boolean(params.on), params.replace);
      if (method === "session.swarm") return applySwarmCall(params.workflow ?? null);
      return Promise.resolve();
    },
  } as unknown as Core;
  const actions = createSessionActions({
    selected,
    coreFor: (m) => (m && online() && (machineOnline()[m] ?? true) ? fakeCore : null),
    onDraftGoal: (on) => draft.set({ ...draft(), goal: on }),
  });

  Storage.getItem("limit").then((v) => {
    if (v) goalLimit.set({ turns: Number(v), tokens: 7 * 1_000_000 + 1 });
  });
  Storage.getItem("scenario").then((v) => {
    if (!v) return;
    if (v === "draft") {
      locked.set(false);
      status.set(null);
      draft.set(freshDraft(0));
    } else if (v === "draft-levels") {
      locked.set(false);
      status.set(null);
      cachedCatalogs.set({ claude: CLAUDE_LEVELS });
      draft.set(freshDraft(0));
    } else if (v === "locked-level") {
      locked.set(true);
      enableConfig.set(true);
      status.set("waiting");
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: "high" });
    } else if (v === "existing-config") {
      locked.set(true);
      enableConfig.set(true);
      status.set("waiting");
      cachedCatalogs.set({ claude: CLAUDE_LEVELS });
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: "high" });
    } else if (v === "existing-config-async") {
      locked.set(true);
      enableConfig.set(true);
      useActions.set(true);
      status.set("stuck");
      cachedCatalogs.set({ claude: { ...CLAUDE_LEVELS, current: null } });
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: null });
    } else if (v === "existing-no-models") {
      locked.set(true);
      enableConfig.set(true);
      status.set("waiting");
      draft.set({ ...freshDraft(0), agent: "opencode", model: null, level: null });
    } else if (v === "draft-readonly-send") {
      locked.set(false);
      canSubmit.set(false);
      sessionKey.set("new:0");
      draft.set(freshDraft(0));
    } else if (v === "long-menu") {
      locked.set(false);
      agents.set(LONG_AGENTS);
      draft.set({ ...freshDraft(0), agent: "claude", model: "m80" });
    } else if (v === "long-names" || v === "long-stale") {
      locked.set(v === "long-stale");
      enableConfig.set(true);
      status.set("waiting");
      agents.set([{ ...LONG_AGENTS[0], enabled: { on: true, models: v === "long-stale" ? ["m2"] : ["remote-magpie/claude/claude-opus-5-6-with-a-million-tokens[1m]", "m2"], manual: [] } }]);
      draft.set({ ...freshDraft(0), agent: "claude", model: "remote-magpie/claude/claude-opus-5-6-with-a-million-tokens[1m]" });
    } else if (v === "existing-goal") {
      locked.set(true);
      enableConfig.set(true);
      useActions.set(true);
      status.set("running");
      cachedCatalogs.set({ claude: CLAUDE_LEVELS });
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: null, goal: true });
    } else if (v === "running") {
      locked.set(true);
      status.set("running");
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", goal: true });
    } else if (v === "existing-swarm") {
      locked.set(true);
      enableConfig.set(true);
      enableSwarm.set(true);
      useActions.set(true);
      splitRefresh.set(true);
      status.set("stuck");
      cachedCatalogs.set({ claude: CLAUDE_LEVELS });
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: "high", workflow: null, swarm: false });
    } else if (v === "existing-swarm-empty") {
      locked.set(true);
      enableConfig.set(true);
      enableSwarm.set(true);
      useActions.set(true);
      splitRefresh.set(true);
      canRecoverWorkflows.set(true);
      workflowsList.set([]);
      status.set("waiting");
      cachedCatalogs.set({ claude: CLAUDE_LEVELS });
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: "high", workflow: null, swarm: false });
    } else if (v === "swarm-locked") {
      locked.set(true);
      status.set("waiting");
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", workflow: "ely", swarm: true });
    } else if (v === "worker") {
      locked.set(true);
      thread.set("reviewer");
      status.set("running");
    } else if (v === "empty-recovery") {
      locked.set(false);
      status.set(null);
      splitRefresh.set(true);
      canRecoverAgents.set(false);
      canRecoverWorkflows.set(false);
      agents.set([]);
      workflowsList.set([]);
      draft.set(freshDraft(0));
    } else if (v === "offline") {
      locked.set(false);
      status.set("running");
      online.set(false);
    }
  });

  keymap.bind({
    "ctrl+1": () => retrying.set(false),
    "ctrl+2": () => sessionKey.set("s2"),
    "ctrl+3": () => draft.set({ ...draft(), goal: false }),
    "ctrl+4": () => online.set(false),
    "ctrl+5": () => status.set("running"),
  });

  const refresh = () => {
    refreshes.set(refreshes() + 1);
    if (!dropOnRefresh()) return;
    setTimeout(() => {
      agents.set(
        agents().map((a) =>
          a.decl.id === "claude" ? { ...a, enabled: { ...a.enabled, models: a.enabled.models.filter((m) => m !== "opus") } } : a,
        ),
      );
    }, 10);
  };

  return (
    <View testID="fixture" onPress={() => {}} class="flex-1 flex-row bg-background">
      <View class="flex-1">
        <Flow
          events={() => (status() === "stuck" ? [...EVENTS, { seq: 3, at: 0, type: "error", message: "boom", kind: "agent" }] : EVENTS)}
          status={() => (thread() === "main" ? status() : null)}
          onOpen={() => {}}
          online={isOnline}
          canContinue={canContinue}
          onContinue={() => {
            if (!canContinue()) return;
            const key = activeKey();
            const tok = composerState.beginSending(key);
            const run = holdSend()
              ? new Promise<void>((resolve, reject) => {
                  settleSend = (ok) => (ok ? resolve() : reject(new Error("held continue rejected")));
                })
              : Promise.resolve();
            void run
              .then(() => continues.set(continues() + 1))
              .catch((e) => console.error(`fixture: continue failed: ${e}`))
              .finally(() => composerState.endSending(key, tok));
          }}
          onOlder={async () => {}}
          more={() => false}
        />
        {thread() === "main" ? (
          <Composer
            sessionKey={activeKey}
            state={composerState}
            locked={locked}
            status={status}
            retrying={retrying}
            goal={() => draft().goal}
            goalLimit={goalLimit}
            swarm={() => draft().swarm}
            agent={() => draft().agent}
            model={() => draft().model}
            level={() => draft().level}
            levels={(agent, model) => cachedLevelsFor(cachedCatalogs()[agent], model)}
            workflow={() => draft().workflow}
            agents={agents}
            workflows={workflowsList}
            online={isOnline}
            canSubmit={canSubmit}
            onSend={async (text) => {
              if (holdSend()) {
                await new Promise<void>((resolve, reject) => {
                  settleSend = (ok) => (ok ? resolve() : reject(new Error("held send rejected")));
                });
                sent.set(`${sessionKey()}:${JSON.stringify(text)}`);
                return;
              }
              if (failSend()) throw new Error("send rejected");
              sent.set(`${sessionKey()}:${JSON.stringify(text)}`);
            }}
            onStop={async () => {
              stops.set(stops() + 1);
              status.set("waiting");
            }}
            onGoal={async (on, replace, limit) => {
              if (limit) {
                goalLimit.set(limit);
                goalCalls.set([...goalCalls(), `limit:${limit.turns ?? "-"}:${limit.tokens ?? "-"}`]);
                return;
              }
              if (useActions()) {
                await actions.switchGoal(on, replace);
                return;
              }
              if (failGoal()) throw new Error("goal rejected");
              if (raceGoal()) {
                draft.set({ ...draft(), goal: on });
                await new Promise((done) => setTimeout(done, 10));
                draft.set({ ...draft(), goal: !on });
                await new Promise((done) => setTimeout(done, 10));
                return;
              }
              goalCalls.set([...goalCalls(), replace ? "replace" : on ? "on" : "off"]);
              draft.set({ ...draft(), goal: on });
            }}
            onSwarm={(on) => draft.set({ ...draft(), swarm: on })}
            onAgent={(a, m) => draft.set({ ...draft(), agent: a, model: m, level: null })}
            onLevel={(l) => draft.set({ ...draft(), level: l })}
            onConfig={async (m, l) => {
              if (!enableConfig()) return;
              if (useActions()) {
                await actions.updateConfig(m, l);
                return;
              }
              configError.set(null);
              if (failConfig()) {
                configError.set(t("composer.error.config_failed"));
                throw new Error("config rejected");
              }
              await applyConfigCall(m, l);
            }}
            onSessionSwarm={enableSwarm() ? (wf) => actions.switchSwarm(wf) : undefined}
            error={() => (useActions() ? actions.error() : configError())}
            onWorkflow={(w) => draft.set({ ...draft(), workflow: w })}
            onRefresh={splitRefresh() ? undefined : refresh}
            onRefreshAgents={
              splitRefresh()
                ? () => {
                    agentRecoveries.set(agentRecoveries() + 1);
                    canRecoverAgents.set(false);
                    agents.set(AGENTS);
                  }
                : undefined
            }
            canRecoverAgents={splitRefresh() ? canRecoverAgents : undefined}
            onRefreshWorkflows={
              splitRefresh()
                ? () => {
                    workflowRecoveries.set(workflowRecoveries() + 1);
                    canRecoverWorkflows.set(false);
                    workflowsList.set(WORKFLOWS);
                  }
                : undefined
            }
            canRecoverWorkflows={splitRefresh() ? canRecoverWorkflows : undefined}
          />
        ) : null}
      </View>
      {platform.desktop ? (
      <View style={{ width: 220, padding: space(2), gap: space(1) }}>
        <Text class="text-foreground">{`sent:${sent()}`}</Text>
        <Text class="text-foreground">{`cont:${continues()}`}</Text>
        <Text class="text-foreground">{`stops:${stops()}`}</Text>
        <Text class="text-foreground">{`goal:${draft().goal}`}</Text>
        <Text class="text-foreground">{`swarm:${draft().swarm}`}</Text>
        <Text class="text-foreground">{`pick:${draft().agent ?? ""}/${draft().model ?? ""}`}</Text>
        <Text class="text-foreground">{`level:${draft().level ?? "none"}`}</Text>
        <Text class="text-foreground">{`wf:${draft().workflow ?? ""}`}</Text>
        <Text class="text-foreground">{`refreshes:${refreshes()}`}</Text>
        <Text class="text-foreground">{`recover:${agentRecoveries()}/${workflowRecoveries()}`}</Text>
        <Text class="text-foreground">{`cfg:${configCalls().join(",")}`}</Text>
        <Text class="text-foreground">{`gcalls:${goalCalls().join(",")}`}</Text>
        <Text class="text-foreground">{`scalls:${swarmCalls().join(",")}`}</Text>
        <Text class="text-foreground">{`st:${status() ?? "none"}`}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(1) }}>
        <View testID="btn-offline" role="button" onPress={() => online.set(false)}>
          <Text class="text-foreground">offline</Text>
        </View>
        <View testID="btn-fail-send" role="button" onPress={() => failSend.set(true)}>
          <Text class="text-foreground">fail-send</Text>
        </View>
        <View testID="btn-hold-send" role="button" onPress={() => holdSend.set(true)}>
          <Text class="text-foreground">hold-send</Text>
        </View>
        <View testID="btn-reject-send" role="button" onPress={() => settleSend?.(false)}>
          <Text class="text-foreground">reject-send</Text>
        </View>
        <View testID="btn-resolve-send" role="button" onPress={() => settleSend?.(true)}>
          <Text class="text-foreground">resolve-send</Text>
        </View>
        <View testID="btn-fail-goal" role="button" onPress={() => failGoal.set(true)}>
          <Text class="text-foreground">fail-goal</Text>
        </View>
        <View testID="btn-hold-goal" role="button" onPress={() => holdGoal.set(true)}>
          <Text class="text-foreground">hold-goal</Text>
        </View>
        <View testID="btn-unhold-goal" role="button" onPress={() => holdGoal.set(false)}>
          <Text class="text-foreground">unhold-goal</Text>
        </View>
        <View testID="btn-resolve-goal" role="button" onPress={() => settleGoal?.(true)}>
          <Text class="text-foreground">resolve-goal</Text>
        </View>
        <View testID="btn-reject-goal" role="button" onPress={() => settleGoal?.(false)}>
          <Text class="text-foreground">reject-goal</Text>
        </View>
        <View testID="btn-status-stuck" role="button" onPress={() => { retrying.set(false); status.set("stuck"); }}>
          <Text class="text-foreground">st-stuck</Text>
        </View>
        <View testID="btn-hold-swarm" role="button" onPress={() => holdSwarm.set(true)}>
          <Text class="text-foreground">hold-swarm</Text>
        </View>
        <View testID="btn-unhold-swarm" role="button" onPress={() => holdSwarm.set(false)}>
          <Text class="text-foreground">unhold-swarm</Text>
        </View>
        <View testID="btn-swarm-busy" role="button" onPress={() => settleSwarm?.("busy")}>
          <Text class="text-foreground">swarm-busy</Text>
        </View>
        <View testID="btn-swarm-fail" role="button" onPress={() => settleSwarm?.("fail")}>
          <Text class="text-foreground">swarm-fail</Text>
        </View>
        <View testID="btn-retrying-on" role="button" onPress={() => { status.set("running"); retrying.set(true); }}>
          <Text class="text-foreground">retry-on</Text>
        </View>
        <View testID="btn-fail-config" role="button" onPress={() => failConfig.set(true)}>
          <Text class="text-foreground">fail-config</Text>
        </View>
        <View testID="btn-hold-config" role="button" onPress={() => holdConfig.set(true)}>
          <Text class="text-foreground">hold-config</Text>
        </View>
        <View testID="btn-unhold-config" role="button" onPress={() => holdConfig.set(false)}>
          <Text class="text-foreground">unhold-config</Text>
        </View>
        <View testID="btn-resolve-config" role="button" onPress={() => settleConfig?.(true)}>
          <Text class="text-foreground">resolve-config</Text>
        </View>
        <View testID="btn-reject-config" role="button" onPress={() => settleConfig?.(false)}>
          <Text class="text-foreground">reject-config</Text>
        </View>
        <View testID="btn-remote" role="button" onPress={() => { machineId.set("remote"); sessionKey.set("s2"); }}>
          <Text class="text-foreground">remote</Text>
        </View>
        <View testID="btn-remote-offline" role="button" onPress={() => machineOnline.set({ ...machineOnline(), remote: false })}>
          <Text class="text-foreground">remote-offline</Text>
        </View>
        <View testID="btn-local" role="button" onPress={() => { machineId.set("local"); sessionKey.set("s1"); }}>
          <Text class="text-foreground">local</Text>
        </View>
        <View testID="btn-race-goal" role="button" onPress={() => raceGoal.set(true)}>
          <Text class="text-foreground">race-goal</Text>
        </View>
        <View testID="btn-drop-refresh" role="button" onPress={() => dropOnRefresh.set(true)}>
          <Text class="text-foreground">drop-refresh</Text>
        </View>
        <View
          testID="btn-fail-catalogs"
          role="button"
          onPress={() => {
            canRecoverAgents.set(true);
            canRecoverWorkflows.set(true);
          }}
        >
          <Text class="text-foreground">fail-catalogs</Text>
        </View>
        <View
          testID="btn-empty-workflows-fail"
          role="button"
          onPress={() => {
            workflowsList.set([]);
            canRecoverWorkflows.set(true);
          }}
        >
          <Text class="text-foreground">empty-wf-fail</Text>
        </View>
        <View testID="btn-s2" role="button" onPress={() => sessionKey.set("s2")}>
          <Text class="text-foreground">s2</Text>
        </View>
        <View testID="btn-s1" role="button" onPress={() => sessionKey.set("s1")}>
          <Text class="text-foreground">s1</Text>
        </View>
        <View
          testID="btn-new"
          role="button"
          onPress={() => {
            const next = freshDraft(draft().rev + 1);
            draft.set(next);
            sessionKey.set(`new:${next.rev}`);
          }}
        >
          <Text class="text-foreground">new</Text>
        </View>
        </View>
      </View>
      ) : null}
    </View>
  );
}

mount(() => (
  <Window id="main" title="Composer">
    <Fixture />
  </Window>
));
