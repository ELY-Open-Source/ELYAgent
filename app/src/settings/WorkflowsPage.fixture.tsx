import { Themes } from "ely/ui";
import { host, locale, mount, signal, Text, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { Composer } from "../composer/Composer";
import { pickWorkflow } from "../composer/model";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog } from "../protocol/Catalog";
import type { Choice } from "../protocol/Choice";
import type { Machine } from "../protocol/Machine";
import type { Workflow } from "../protocol/Workflow";
import type { WorkflowSave } from "../protocol/WorkflowSave";
import { space, type } from "../ui/tokens";
import { PrefsStore, type PrefsStorage } from "./prefs";
import { SettingsPane } from "./Settings";
import { WorkflowsPage } from "./WorkflowsPage";

const BUILTIN_ELY: Workflow = {
  name: "ely",
  roles: [
    { name: "main", agent: "claude", model: "claude-opus-4-6", level: "medium" },
    { name: "reviewer", agent: "codex", model: "gpt-5.4", level: "high" },
    { name: "writer", agent: "agy", model: "gemini-4-neon", level: "medium" },
  ],
  prompt: "Work through TASKS.md in order.\nUse `ely ask <role>` for Workers.\n",
  default: true,
  builtin: true,
};

function makeAgents(): AgentInfo[] {
  return [
    {
      decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude", "acp"] },
      builtin: true,
      found: { id: "claude", path: "/usr/bin/claude", version: { Ok: "2.1.114" } },
      enabled: { on: true, models: ["claude-opus-4-6", "claude-sonnet-4-6"], manual: [] },
      catalog: { models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }, { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }], current: "claude-opus-4-6", levels: [{ id: "high", name: "High" }, { id: "max", name: "Max" }] },
      checks: null,
      fit: "worker",
      checking: false, login: false,
    },
    {
      decl: { id: "codex", name: "Codex", detect: "codex", command: ["codex", "acp"] },
      builtin: true,
      found: { id: "codex", path: "/usr/bin/codex", version: { Ok: "0.118.0" } },
      enabled: { on: true, models: ["gpt-5.4"], manual: [] },
      checks: null,
      fit: "worker",
      checking: false, login: false,
    },
    {
      decl: { id: "pi", name: "pi", detect: "pi", command: ["pi", "acp"] },
      builtin: true,
      found: { id: "pi", path: "/usr/bin/pi", version: { Ok: "0.4.2" } },
      enabled: { on: true, models: ["pi-1"], manual: [] },
      checks: null,
      fit: "main_only",
      checking: false, login: false,
    },
    {
      decl: { id: "agy", name: "Antigravity", detect: "agy", command: ["agy", "acp"] },
      builtin: true,
      found: { id: "agy", path: "/usr/bin/agy", version: { Ok: "1.5.27" } },
      enabled: { on: false, models: ["gemini-4-neon"], manual: [] },
      checks: null,
      fit: "worker",
      checking: false, login: false,
    },
  ];
}

function cloneWorkflows(list: readonly Workflow[]): Workflow[] {
  return list.map((w) => ({ ...w, roles: w.roles.map((r) => ({ ...r })) }));
}

function cloneAgents(list: readonly AgentInfo[]): AgentInfo[] {
  return list.map((a) => ({
    ...a,
    enabled: { on: a.enabled.on, models: [...a.enabled.models], manual: [...a.enabled.manual] },
  }));
}

function Fixture() {
  const machines = signal<Machine[]>([
    { id: "local", name: "RaidenMei", online: true },
    { id: "mac", name: "MacBook", online: false },
  ]);

  const workflowsByMachine: Record<string, Workflow[]> = {
    local: cloneWorkflows([BUILTIN_ELY]),
    mac: cloneWorkflows([BUILTIN_ELY]),
  };
  const agentsByMachine: Record<string, AgentInfo[]> = {
    local: makeAgents(),
    mac: makeAgents(),
  };

  const syncedLocal = signal<Workflow[]>(cloneWorkflows(workflowsByMachine.local));
  const syncedAgents = signal<AgentInfo[]>(cloneAgents(agentsByMachine.local));
  const settingsOpen = signal(true);
  const holdSave = signal(false);
  const holdNextLoad = signal(false);
  const holdNextAgents = signal(false);
  let failNextAgents = false;
  /** What App's shared store holds of Codex's models: nothing until host `codex-catalog`, as a slow probe leaves it. */
  const codexCatalog = signal<Catalog | null>(null);
  host.on("codex-catalog", (levels: Choice[]) => codexCatalog.set({ models: [{ id: "gpt-5.4", name: "GPT-5.4" }], current: "gpt-5.4", levels }));
  let releaseSave: (() => void) | null = null;
  let releaseLoad: (() => void) | null = null;
  let releaseAgents: (() => void) | null = null;
  let workflowSeq = 0;
  /** What App's catalog cache would hold once `fixture-mac-online` turns it on: each machine's last listed agents and workflows. */
  let useCache = false;
  const cachedAgents: Record<string, AgentInfo[]> = {};
  const cachedWorkflows: Record<string, Workflow[]> = {};

  const listWorkflows = async (machineId: string): Promise<Workflow[]> => {
    const seq = machineId === "local" ? ++workflowSeq : 0;
    const snap = cloneWorkflows(workflowsByMachine[machineId] ?? []);
    if (holdNextLoad()) {
      holdNextLoad.set(false);
      await new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
    }
    if (machineId === "local" && seq === workflowSeq) syncedLocal.set(snap);
    cachedWorkflows[machineId] = cloneWorkflows(snap);
    return snap;
  };

  const agentLists = signal(0);
  const listAgents = async (machineId: string): Promise<Agents> => {
    agentLists.set(agentLists() + 1);
    if (holdNextAgents()) {
      holdNextAgents.set(false);
      await new Promise<void>((resolve) => {
        releaseAgents = resolve;
      });
    }
    if (failNextAgents) {
      failNextAgents = false;
      throw new Error("agents list down");
    }
    cachedAgents[machineId] = cloneAgents(agentsByMachine[machineId] ?? []);
    return {
      agents: cloneAgents(agentsByMachine[machineId] ?? []),
      catalog: null,
    };
  };

  const applySave = (machineId: string, req: WorkflowSave) => {
    const list = workflowsByMachine[machineId] ?? [];
    const w = req.workflow;
    if (req.default_only) {
      if (!w.default) throw new Failed({ kind: "bad_request", message: "default_only requires default=true" });
      if (!list.some((x) => x.name === w.name)) {
        throw new Failed({ kind: "workflow_not_found", message: "missing" });
      }
      workflowsByMachine[machineId] = list.map((x) => ({ ...x, default: x.name === w.name }));
      return;
    }
    const isBuiltinEdit = req.previous === "ely" && w.name === "ely";
    if ((w.name === "ely" || req.previous === "ely") && !isBuiltinEdit) {
      throw new Failed({ kind: "builtin", message: "ely is built-in" });
    }
    const agentList = agentsByMachine[machineId] ?? [];
    for (const r of w.roles) {
      const a = agentList.find((x) => x.decl.id === r.agent);
      if (!a || !a.enabled.on) throw new Failed({ kind: "agent_disabled", message: r.agent });
      if (r.model && !a.enabled.models.includes(r.model)) {
        throw new Failed({ kind: "model_disabled", message: r.model });
      }
    }
    if ((req.previous ?? null) !== w.name && list.some((x) => x.name === w.name)) {
      throw new Failed({ kind: "duplicate", message: "exists" });
    }
    const next: Workflow = { ...w, builtin: isBuiltinEdit, roles: w.roles.map((r) => ({ ...r })) };
    const withoutOld = list.filter((x) => x.name !== (req.previous ?? w.name));
    const merged = [...withoutOld, next].sort((a, b) =>
      a.builtin ? -1 : b.builtin ? 1 : a.name.localeCompare(b.name),
    );
    const kept = list.some((x) => x.name === (req.previous ?? w.name) && x.default);
    workflowsByMachine[machineId] = merged.map((x) => (x.name === next.name ? { ...x, default: kept } : x));
  };

  const restricted = signal<string[]>([]);
  /** What this machine's Core holds, the default starred; host `refuse` fails every change, `lose-list` loses the list read after one. */
  const coreList = signal("");
  const noteCore = () => coreList.set(workflowsByMachine.local.map((w) => `${w.name}${w.default ? "*" : ""}`).join(","));
  noteCore();
  let refuse = false;
  let loseList = false;
  host.on<boolean>("refuse", (on) => (refuse = on));
  host.on<boolean>("lose-list", (on) => (loseList = on));
  const changed = async (machineId: string) => {
    noteCore();
    return loseList ? { workflows: null, listError: new Error("list lost") } : { workflows: await listWorkflows(machineId) };
  };
  const saveWorkflow = async (machineId: string, req: WorkflowSave) => {
    restricted.set([...restricted(), "workflows.save"]);
    if (holdSave()) {
      await new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
    }
    if (refuse) throw new Error("refused");
    applySave(machineId, req);
    return changed(machineId);
  };

  const deleteWorkflow = async (machineId: string, name: string) => {
    restricted.set([...restricted(), "workflows.delete"]);
    if (refuse) throw new Error("refused");
    if (name === "ely") throw new Failed({ kind: "builtin", message: "ely is built-in" });
    const list = workflowsByMachine[machineId] ?? [];
    const target = list.find((x) => x.name === name);
    if (!target) throw new Failed({ kind: "workflow_not_found", message: "missing" });
    const remaining = list.filter((x) => x.name !== name);
    workflowsByMachine[machineId] = target.default
      ? remaining.map((x) => ({ ...x, default: x.name === "ely" }))
      : remaining;
    return changed(machineId);
  };

  const mem = new Map<string, string>();
  const storage: PrefsStorage = {
    getItem: async (k) => mem.get(k) ?? null,
    setItem: async (k, v) => void mem.set(k, v),
  };
  const prefs = new PrefsStore({
    storage,
    themes: Themes,
    currentLocale: locale,
    setLocale: (tag) => setLocale(tag),
  });

  const machineOnline = (id: string | null) => machines().some((m) => m.id === id && m.online);
  const defaultSummary = () => `default:${pickWorkflow(syncedLocal(), null) ?? "none"}`;
  const namesSummary = () => `names:${syncedLocal().map((w) => w.name).join(",")}`;
  const qaPromptSummary = () => {
    const qa = workflowsByMachine.local.find((w) => w.name === "qa-flow");
    return `qa-prompt:${qa?.prompt ?? "none"}`;
  };
  const qaPrompt = signal(qaPromptSummary());

  return (
    <View testID="workflows-fixture" class="flex-1 bg-background" style={{ gap: space(3), padding: space(3) }}>
      <View style={{ flexDirection: "row", gap: space(3), alignItems: "center", flexWrap: "wrap" }}>
        <View testID="composer-default-workflow" accessibilityLabel={defaultSummary()}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>
            {defaultSummary()}
          </Text>
        </View>
        <View testID="composer-workflow-names" accessibilityLabel={namesSummary()}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>
            {namesSummary()}
          </Text>
        </View>
        <View testID="server-qa-prompt" accessibilityLabel={qaPrompt()}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size }}>
            {qaPrompt()}
          </Text>
        </View>
        <View
          testID="fixture-toggle-settings"
          role="button"
          focusable
          onPress={() => settingsOpen.set(!settingsOpen())}
        >
          <Text style={{ fontSize: type.small.size }}>toggle-settings</Text>
        </View>
        <View testID="fixture-hold-save" role="button" focusable onPress={() => holdSave.set(true)}>
          <Text style={{ fontSize: type.small.size }}>hold-save</Text>
        </View>
        <View
          testID="fixture-release-save"
          role="button"
          focusable
          onPress={() => {
            holdSave.set(false);
            releaseSave?.();
            releaseSave = null;
          }}
        >
          <Text style={{ fontSize: type.small.size }}>release-save</Text>
        </View>
        <View
          testID="fixture-external-edit-qa"
          role="button"
          focusable
          onPress={() => {
            workflowsByMachine.local = workflowsByMachine.local.map((w) =>
              w.name === "qa-flow" ? { ...w, prompt: "Updated by client B." } : w,
            );
            qaPrompt.set(qaPromptSummary());
          }}
        >
          <Text style={{ fontSize: type.small.size }}>ext-edit-qa</Text>
        </View>
        <View
          testID="fixture-external-disable-sonnet"
          role="button"
          focusable
          onPress={() => {
            agentsByMachine.local = agentsByMachine.local.map((a) =>
              a.decl.id === "claude"
                ? { ...a, enabled: { ...a.enabled, models: ["claude-opus-4-6"] } }
                : a,
            );
            syncedAgents.set(cloneAgents(agentsByMachine.local));
          }}
        >
          <Text style={{ fontSize: type.small.size }}>ext-disable-sonnet</Text>
        </View>
        <View
          testID="fixture-reconnect-held"
          role="button"
          focusable
          onPress={() => {
            holdNextLoad.set(true);
            machines.set(machines().map((m) => (m.id === "local" ? { ...m, online: false } : m)));
            setTimeout(() => {
              machines.set(machines().map((m) => (m.id === "local" ? { ...m, online: true } : m)));
            }, 0);
          }}
        >
          <Text style={{ fontSize: type.small.size }}>reconnect-held</Text>
        </View>
        <View
          testID="fixture-release-load"
          role="button"
          focusable
          onPress={() => {
            releaseLoad?.();
            releaseLoad = null;
          }}
        >
          <Text style={{ fontSize: type.small.size }}>release-load</Text>
        </View>
        <View
          testID="fixture-hold-agents"
          role="button"
          focusable
          onPress={() => holdNextAgents.set(true)}
        >
          <Text style={{ fontSize: type.small.size }}>hold-agents</Text>
        </View>
        <View
          testID="fixture-release-agents"
          role="button"
          focusable
          onPress={() => {
            releaseAgents?.();
            releaseAgents = null;
          }}
        >
          <Text style={{ fontSize: type.small.size }}>release-agents</Text>
        </View>
        <View testID="fixture-fail-agents" role="button" focusable onPress={() => (failNextAgents = true)}>
          <Text style={{ fontSize: type.small.size }}>fail-agents</Text>
        </View>
        <View
          testID="fixture-mac-online"
          role="button"
          focusable
          onPress={() => {
            useCache = true;
            machines.set(machines().map((m) => ({ ...m, online: true })));
          }}
        >
          <Text style={{ fontSize: type.small.size }}>mac-online</Text>
        </View>
        <View
          testID="fixture-only-main"
          role="button"
          focusable
          onPress={() => {
            agentsByMachine.local = agentsByMachine.local.map((a) => (a.decl.id === "pi" ? a : { ...a, enabled: { ...a.enabled, on: false } }));
            syncedAgents.set(cloneAgents(agentsByMachine.local));
          }}
        >
          <Text style={{ fontSize: type.small.size }}>only-main</Text>
        </View>
        <View
          testID="fixture-enable-worker"
          role="button"
          focusable
          onPress={() => {
            agentsByMachine.local = agentsByMachine.local.map((a) =>
              a.decl.id === "codex" ? { ...a, enabled: { ...a.enabled, on: true } } : a,
            );
            syncedAgents.set(cloneAgents(agentsByMachine.local));
          }}
        >
          <Text style={{ fontSize: type.small.size }}>enable-worker</Text>
        </View>
        <Text testID="core-list" accessibilityLabel={coreList()} style={{ fontSize: type.small.size }}>
          core
        </Text>
        <Text testID="agent-lists" accessibilityLabel={String(agentLists())} style={{ fontSize: type.small.size }}>
          {`lists:${agentLists()}`}
        </Text>
        <Text testID="restricted" accessibilityLabel={restricted().join("|")} style={{ fontSize: type.small.size }}>
          restricted:{restricted().join("|")}
        </Text>
      </View>

      <View class="flex-1" style={{ minHeight: 0 }}>
        {settingsOpen() ? (
          <SettingsPane
            prefs={prefs}
            machines={machines}
            tab={() => "workflows"}
            workflows={(machineId) => (
              <WorkflowsPage
                machineId={machineId}
                online={machineOnline}
                onListWorkflows={listWorkflows}
                onListAgents={listAgents}
                initialAgents={(m) => (useCache ? (cachedAgents[m] ?? []) : [])}
                initialWorkflows={(m) => (useCache ? (cachedWorkflows[m] ?? []) : [])}
                catalog={(m, id) => (id === "codex" ? codexCatalog() : (agentsByMachine[m ?? ""]?.find((a) => a.decl.id === id)?.catalog ?? null))}
                onSave={async (id, req) => {
                  const res = await saveWorkflow(id, req);
                  qaPrompt.set(qaPromptSummary());
                  return res;
                }}
                onDelete={deleteWorkflow}
              />
            )}
          />
        ) : (
          <Composer
            sessionKey={() => "draft"}
            locked={() => false}
            status={() => null}
            goal={() => false}
            swarm={() => true}
            agent={() => null}
            model={() => null}
            workflow={() => null}
            agents={syncedAgents}
            workflows={syncedLocal}
            online={() => true}
            onSend={async () => {}}
            onGoal={() => {}}
          />
        )}
      </View>
    </View>
  );
}

mount(() => <Fixture />);
