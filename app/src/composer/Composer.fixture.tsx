import { mount, platform, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Flow } from "../flow/Flow";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Status } from "../protocol/Status";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Workflow } from "../protocol/Workflow";
import { space } from "../ui/tokens";
import { Composer } from "./Composer";
import { cachedLevelsFor } from "./model";

const AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus", "sonnet"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false,
  },
  {
    decl: { id: "codex", name: "Codex", detect: "codex", command: ["codex"] },
    builtin: true,
    found: { id: "codex", path: "/bin/codex", version: { Ok: "1.0" } },
    enabled: { on: false, models: ["gpt"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false,
  },
  {
    decl: { id: "opencode", name: "OpenCode", detect: "opencode", command: ["opencode"] },
    builtin: true,
    found: { id: "opencode", path: "/bin/opencode", version: { Ok: "1.0" } },
    enabled: { on: true, models: [], manual: [] },
    checks: null,
    fit: "main_only",
    checking: false,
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
    checking: false,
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
  const raceGoal = signal(false);
  const dropOnRefresh = signal(false);
  const refreshes = signal(0);
  const sent = signal("none");
  const stops = signal(0);
  let settleSend: ((ok: boolean) => void) | null = null;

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
      status.set("waiting");
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", level: "high" });
    } else if (v === "draft-readonly-send") {
      locked.set(false);
      canSubmit.set(false);
      sessionKey.set("new:0");
      draft.set(freshDraft(0));
    } else if (v === "long-menu") {
      locked.set(false);
      agents.set(LONG_AGENTS);
      draft.set({ ...freshDraft(0), agent: "claude", model: "m80" });
    } else if (v === "running") {
      locked.set(true);
      status.set("running");
      draft.set({ ...freshDraft(0), agent: "claude", model: "opus", goal: true });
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
          events={() => EVENTS}
          status={() => (thread() === "main" ? status() : null)}
          onOpen={() => {}}
          online={online}
          onContinue={() => {}}
          onOlder={async () => {}}
          more={() => false}
        />
        {thread() === "main" ? (
          <Composer
            sessionKey={sessionKey}
            locked={locked}
            status={status}
            goal={() => draft().goal}
            swarm={() => draft().swarm}
            agent={() => draft().agent}
            model={() => draft().model}
            level={() => draft().level}
            levels={(agent, model) => cachedLevelsFor(cachedCatalogs()[agent], model)}
            workflow={() => draft().workflow}
            agents={agents}
            workflows={workflowsList}
            online={online}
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
            onGoal={async (on) => {
              if (failGoal()) throw new Error("goal rejected");
              if (raceGoal()) {
                draft.set({ ...draft(), goal: on });
                await new Promise((done) => setTimeout(done, 10));
                draft.set({ ...draft(), goal: !on });
                await new Promise((done) => setTimeout(done, 10));
                return;
              }
              draft.set({ ...draft(), goal: on });
            }}
            onSwarm={(on) => draft.set({ ...draft(), swarm: on })}
            onAgent={(a, m) => draft.set({ ...draft(), agent: a, model: m, level: null })}
            onLevel={(l) => draft.set({ ...draft(), level: l })}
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
      <View style={{ width: 200, padding: space(4), gap: space(1) }}>
        <Text class="text-foreground">{`sent:${sent()}`}</Text>
        <Text class="text-foreground">{`stops:${stops()}`}</Text>
        <Text class="text-foreground">{`goal:${draft().goal}`}</Text>
        <Text class="text-foreground">{`swarm:${draft().swarm}`}</Text>
        <Text class="text-foreground">{`pick:${draft().agent ?? ""}/${draft().model ?? ""}`}</Text>
        <Text class="text-foreground">{`level:${draft().level ?? "none"}`}</Text>
        <Text class="text-foreground">{`wf:${draft().workflow ?? ""}`}</Text>
        <Text class="text-foreground">{`refreshes:${refreshes()}`}</Text>
        <Text class="text-foreground">{`recover:${agentRecoveries()}/${workflowRecoveries()}`}</Text>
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
      ) : null}
    </View>
  );
}

mount(() => (
  <Window id="main" title="Composer">
    <Fixture />
  </Window>
));
