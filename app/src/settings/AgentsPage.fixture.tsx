import { Themes } from "ely/ui";
import { host, locale, mount, signal, Text, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { Composer } from "../composer/Composer";
import { agentChoices } from "../composer/model";
import { agentSignature } from "../net/catalog";
import { Failed } from "../net/core";
import type { AgentChange } from "../protocol/AgentChange";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog } from "../protocol/Catalog";
import type { Machine } from "../protocol/Machine";
import { space, type } from "../ui/tokens";
import { AgentsPage } from "./AgentsPage";
import { PrefsStore, type PrefsStorage } from "./prefs";
import { SettingsPane } from "./Settings";

const BUILTIN_TEN: Array<[string, string, string, "worker" | "main_only"]> = [
  ["claude", "Claude Code", "2.1.114", "worker"],
  ["codex", "Codex", "codex-cli 0.179.0", "worker"],
  ["agy", "Antigravity", "1.5.27", "worker"],
  ["opencode", "OpenCode", "2.5.1", "main_only"],
  ["pi", "pi", "0.4.2", "main_only"],
  ["omp", "omp", "0.9.0", "main_only"],
  ["devin", "Devin", "devin 3000.17.16 (fd34b432f577)", "main_only"],
  ["grok", "Grok Build", "grok 1.0.112 (87734434fd21) [stable]", "main_only"],
  ["droid", "Factory", "0.7.4", "main_only"],
  ["kimi", "Kimi Code", "1.0.5", "main_only"],
];

const CATALOGS: Record<string, Catalog> = {
  claude: {
    models: [
      { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    ],
    current: "claude-opus-4-6",
    levels: [],
  },
  codex: {
    models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
    current: "gpt-5.4",
    levels: [],
  },
};

function makeInitialTen(): AgentInfo[] {
  return BUILTIN_TEN.map(([id, name, ver, fit]) => ({
    decl: { id, name, detect: id, command: [id, "acp"] },
    builtin: true,
    found: { id, path: `/usr/bin/${id}`, version: { Ok: ver } },
    enabled: {
      on: id === "claude" || id === "codex",
      models: id === "claude" ? ["claude-opus-4-6", "claude-sonnet-4-6"] : id === "codex" ? ["gpt-5.4"] : [],
      manual: [],
    },
    checks: null,
    fit,
    checking: false, login: false,
    ...(id === "pi"
      ? {
          login: true,
          caps: {
            resume: false,
            fork: false,
            image: false,
            resource: false,
            modes: [],
            auth: [
              { id: "ely-login", name: "Log in" },
              { id: "ely-sso", name: "SSO" },
              { id: "ely-terminal", name: "Terminal", terminal: { args: ["login"], env: { PI_MODE: "x y" } as Record<string, string> } },
              { id: "ely-bad-env", name: "Bad env", terminal: { args: ["login"], env: { "PI-MODE": "x" } as Record<string, string> } },
            ],
          },
        }
      : null),
  }));
}

function Fixture() {
  const machines = signal<Machine[]>([
    { id: "local", name: "RaidenMei", online: true },
    { id: "mac", name: "MacBook", online: false },
  ]);
  const phoneBack = signal(false);

  const storeByMachine: Record<string, AgentInfo[]> = {
    local: makeInitialTen(),
    mac: [
      {
        decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude", "acp"] },
        builtin: true,
        found: { id: "claude", path: "/opt/homebrew/bin/claude", version: { Ok: "2.1.120" } },
        enabled: { on: true, models: ["claude-opus-4-6"], manual: [] },
        checks: null,
        fit: "worker",
        checking: false, login: false,
      },
    ],
  };

  const syncedLocal = signal<AgentInfo[]>(makeInitialTen());
  const checkPolls = new Map<string, number>();
  const holdCatalog = signal(false);
  const holdList = signal(false);
  const failNextPoll = signal(false);
  const failNextListAny = signal(false);
  const failNextCatalog = signal(false);
  const holdUpdate = signal(false);
  const failNextUpdate = signal(false);
  let releaseUpdate: (() => void) | null = null;
  const pollErrors = signal(0);
  const catalogCalls = signal(0);
  const restricted = signal<string[]>([]);
  let piLoggedIn = false;
  let piLoginTries = 0;
  const pageKey = signal(0);
  const seededAgents = signal<AgentInfo[]>([]);
  /** The list the app keeps of this machine, null before one arrived. */
  const sharedAgents = signal<AgentInfo[] | null>(null);
  const seededCatalogs = signal<Record<string, Catalog>>({});
  /** App's shared store: a seeded catalog while its agent is the one last listed. */
  const sharedCatalog = (machineId: string | null, id: string): Catalog | null => {
    const [seed, now] = [seededAgents(), syncedLocal()].map((list) => list.find((a) => a.decl.id === id));
    return machineId === "local" && seed && now && agentSignature(seed) === agentSignature(now) ? (seededCatalogs()[id] ?? null) : null;
  };
  host.on("late-catalog", () => {
    seededAgents.set(cloneAgents(storeByMachine.local));
    seededCatalogs.set({ claude: CATALOGS.claude });
  });
  let releaseCatalog: (() => void) | null = null;
  const heldLists: Array<() => void> = [];
  let localAgentsSeq = 0;

  const cloneAgents = (list: AgentInfo[]): AgentInfo[] =>
    list.map((a) => ({
      ...a,
      found: a.found ? { ...a.found, version: { ...a.found.version } } : null,
      enabled: { on: a.enabled.on, models: [...a.enabled.models], manual: [...a.enabled.manual] },
    }));

  // Mirrors App.tsx's single shared fetchAgentsList: both App refresh and AgentsPage share `localAgentsSeq`.
  const localReads = signal(0);
  const fetchLocalShared = async (): Promise<Agents> => {
    const seq = ++localAgentsSeq;
    localReads.set(seq);
    const res = await rawList("local");
    if (seq === localAgentsSeq) {
      syncedLocal.set(res.agents);
      sharedAgents.set(res.agents);
    }
    return res;
  };

  const rawList = async (machineId: string, catalogId?: string): Promise<Agents> => {
    const list = storeByMachine[machineId] ?? [];
    if (!catalogId && failNextListAny()) {
      failNextListAny.set(false);
      pollErrors.set(pollErrors() + 1);
      throw new Failed({ kind: "unavailable", message: "transient list error" });
    }
    // Fail the 2nd poll while any agent is checking when armed, simulating a transient error mid-self-check.
    if (!catalogId && failNextPoll() && list.some((a) => a.checking && (checkPolls.get(a.decl.id) ?? 0) >= 1)) {
      failNextPoll.set(false);
      pollErrors.set(pollErrors() + 1);
      throw new Failed({ kind: "unavailable", message: "transient error" });
    }
    // Snapshot agents before slow catalog probe, matching Core's server.rs:221 timing.
    const snapshot = cloneAgents(list);
    if (!catalogId && holdList()) {
      await new Promise<void>((r) => heldLists.push(r));
      return { agents: snapshot, catalog: null };
    }
    if (catalogId) {
      catalogCalls.set(catalogCalls() + 1);
      if (holdCatalog()) {
        await new Promise<void>((r) => (releaseCatalog = r));
      }
      if (failNextCatalog()) {
        failNextCatalog.set(false);
        throw new Failed({ kind: "unavailable", message: "catalog of the old version failed" });
      }
    }
    if (!catalogId) {
      // Simulate background self-check completing on the 2nd successful poll after a custom agent is added.
      for (const item of list) {
        if (item.checking) {
          const count = (checkPolls.get(item.decl.id) ?? 0) + 1;
          checkPolls.set(item.decl.id, count);
          if (count >= 2) {
            item.checking = false;
            item.fit = "worker";
          }
        }
      }
    }
    let catalog: Catalog | null = null;
    if (catalogId) {
      if (catalogId === "pi" && !piLoggedIn) {
        throw new Failed({ kind: "needs_login", message: "Authentication required" });
      }
      if (catalogId === "pi") return { agents: snapshot, catalog: { models: [{ id: "pi-1", name: "Pi One" }], current: null, levels: [] } };
      const entry = list.find((a) => a.decl.id === catalogId);
      if (entry && !entry.builtin) {
        // Return distinct models per custom command so reusing an ID exposes any stale catalog cache.
        const tag = entry.decl.command.join(" ");
        catalog = { models: [{ id: `m-${tag}`, name: `Model (${tag})` }], current: null, levels: [] };
      } else if (catalogId === "claude" && entry?.found?.version && "Ok" in entry.found.version && entry.found.version.Ok !== "2.1.114") {
        const ver = entry.found.version.Ok;
        catalog = { models: [{ id: `claude-${ver}`, name: `Claude ${ver}` }], current: `claude-${ver}`, levels: [] };
      } else {
        catalog = CATALOGS[catalogId] ?? { models: [], current: null, levels: [] };
      }
    }
    return {
      agents: catalogId ? snapshot : cloneAgents(list),
      catalog,
    };
  };

  const onList = (machineId: string, catalogId?: string): Promise<Agents> => {
    if (!catalogId && machineId === "local") return fetchLocalShared();
    return rawList(machineId, catalogId).then((res) => {
      if (catalogId && res.catalog) seededCatalogs.set(Object.fromEntries(Object.entries(seededCatalogs()).filter(([id]) => id !== catalogId)));
      return res;
    });
  };

  const onLogin = async (machineId: string, agentId: string, method: string): Promise<Agents> => {
    restricted.set([...restricted(), "agents.login"]);
    if (holdCatalog()) await new Promise<void>((r) => (releaseCatalog = r));
    if (agentId !== "pi" || method !== "ely-login") return Promise.reject(new Failed({ kind: "bad_request", message: method }));
    if (++piLoginTries === 1) return Promise.reject(new Failed({ kind: "needs_login", message: "Login cancelled" }));
    piLoggedIn = true;
    for (const a of storeByMachine[machineId] ?? []) if (a.decl.id === agentId) a.login = false;
    return rawList(machineId, agentId);
  };

  /** Applies the change, then lists the agents as the app's own `updateAgent` does. */
  const onUpdate = async (machineId: string, change: AgentChange, relist = true): Promise<Agents | void> => {
    await applyChange(machineId, change);
    if (relist) return onList(machineId).catch((e) => console.error(`fixture: agents.list after update failed: ${e}`));
  };
  const applyChange = async (machineId: string, change: AgentChange): Promise<void> => {
    restricted.set([...restricted(), "agents.update"]);
    if ((change.op === "add_model" || change.op === "model") && holdUpdate()) await new Promise<void>((r) => (releaseUpdate = r));
    if (failNextUpdate()) {
      failNextUpdate.set(false);
      throw new Failed({ kind: "unavailable", message: "update for the old version failed" });
    }
    const list = storeByMachine[machineId] ?? [];
    switch (change.op) {
      case "enable": {
        const entry = list.find((a) => a.decl.id === change.id);
        if (!entry) throw new Failed({ kind: "unknown_agent", message: change.id });
        if (change.on && !entry.found) throw new Failed({ kind: "not_installed", message: change.id });
        if (change.on && entry.fit === "unusable") throw new Failed({ kind: "unusable", message: change.id });
        entry.enabled.on = change.on;
        return;
      }
      case "model": {
        const entry = list.find((a) => a.decl.id === change.agent);
        if (!entry || !entry.enabled.on) throw new Failed({ kind: "agent_disabled", message: change.agent });
        entry.enabled.models = entry.enabled.models.filter((m) => m !== change.model);
        if (change.on) entry.enabled.models.push(change.model);
        return;
      }
      case "add_model": {
        const entry = list.find((a) => a.decl.id === change.agent);
        if (!entry || !entry.enabled.on) throw new Failed({ kind: "agent_disabled", message: change.agent });
        if (!entry.enabled.manual.includes(change.model)) entry.enabled.manual.push(change.model);
        if (!entry.enabled.models.includes(change.model)) entry.enabled.models.push(change.model);
        return;
      }
      case "add": {
        if (list.some((a) => a.decl.id === change.decl.id)) {
          throw new Failed({ kind: "duplicate", message: change.decl.id });
        }
        checkPolls.set(change.decl.id, 0);
        list.push({
          decl: change.decl,
          builtin: false,
          found: { id: change.decl.id, path: `/usr/local/bin/${change.decl.detect}`, version: { Ok: "0.1.0" } },
          enabled: { on: false, models: [], manual: [] },
          checks: null,
          fit: "unusable",
          checking: true, login: false,
        });
        return;
      }
      case "remove": {
        const idx = list.findIndex((a) => a.decl.id === change.id);
        if (idx >= 0) list.splice(idx, 1);
        return;
      }
    }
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

  const choicesSummary = () =>
    agentChoices(syncedLocal())
      .map((c) => (c.model ? `${c.agent}:${c.model}` : c.agent))
      .join(",");

  const machineOnline = (id: string | null) => machines().some((m) => m.id === id && m.online);

  return (
    <View testID="fixture" class="flex-1 bg-background">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2), padding: space(2), alignItems: "center" }}>
        <View
          testID="toggle-long-machine"
          role="button"
          focusable={false}
          onPress={() => {
            const next = !phoneBack();
            phoneBack.set(next);
            machines.set(
              machines().map((m) =>
                m.id === "local" ? { ...m, name: next ? "Production Build Workstation Alpha-09 Long" : "RaidenMei" } : m,
              ),
            );
          }}
        >
          <Text style={{ fontSize: type.small.size }}>long:{String(phoneBack())}</Text>
        </View>
        <View
          testID="toggle-mac-online"
          role="button"
          focusable={false}
          onPress={() => machines.set(machines().map((m) => (m.id === "mac" ? { ...m, online: !m.online } : m)))}
        >
          <Text style={{ fontSize: type.small.size }}>mac-online:{String(machineOnline("mac"))}</Text>
        </View>
        <View testID="toggle-hold-catalog" role="button" focusable={false} onPress={() => holdCatalog.set(!holdCatalog())}>
          <Text style={{ fontSize: type.small.size }}>hold-cat:{String(holdCatalog())}</Text>
        </View>
        <View
          testID="release-catalog"
          role="button"
          focusable={false}
          onPress={() => {
            releaseCatalog?.();
            releaseCatalog = null;
          }}
        >
          <Text style={{ fontSize: type.small.size }}>release-cat</Text>
        </View>
        <View testID="arm-fail-poll" role="button" focusable={false} onPress={() => failNextPoll.set(true)}>
          <Text style={{ fontSize: type.small.size }}>fail-poll</Text>
        </View>
        <View testID="arm-fail-catalog" role="button" focusable={false} onPress={() => failNextCatalog.set(true)}>
          <Text style={{ fontSize: type.small.size }}>fail-catalog</Text>
        </View>
        <View testID="arm-fail-any" role="button" focusable={false} onPress={() => failNextListAny.set(true)}>
          <Text style={{ fontSize: type.small.size }}>fail-any</Text>
        </View>
        <View testID="toggle-hold-list" role="button" focusable={false} onPress={() => holdList.set(!holdList())}>
          <Text style={{ fontSize: type.small.size }}>hold-list:{String(holdList())}</Text>
        </View>
        <View testID="release-list" role="button" focusable={false} onPress={() => heldLists.shift()?.()}>
          <Text style={{ fontSize: type.small.size }}>release-list</Text>
        </View>
        <View testID="app-refresh" role="button" focusable={false} onPress={() => void fetchLocalShared()}>
          <Text style={{ fontSize: type.small.size }}>app-refresh</Text>
        </View>
        <View testID="hold-update" role="button" focusable={false} onPress={() => holdUpdate.set(true)}>
          <Text style={{ fontSize: type.small.size }}>hold-update</Text>
        </View>
        <View
          testID="release-update"
          role="button"
          focusable={false}
          onPress={() => {
            holdUpdate.set(false);
            releaseUpdate?.();
            releaseUpdate = null;
          }}
        >
          <Text style={{ fontSize: type.small.size }}>release-update</Text>
        </View>
        <View testID="reopen-page" role="button" focusable={false} onPress={() => pageKey.set(pageKey() + 1)}>
          <Text style={{ fontSize: type.small.size }}>reopen-page</Text>
        </View>
        <View
          testID="fail-release-update"
          role="button"
          focusable={false}
          onPress={() => {
            failNextUpdate.set(true);
            holdUpdate.set(false);
            releaseUpdate?.();
            releaseUpdate = null;
          }}
        >
          <Text style={{ fontSize: type.small.size }}>fail-release-update</Text>
        </View>
        <View
          testID="bump-claude-live"
          role="button"
          focusable={false}
          onPress={() => {
            const claude = storeByMachine.local.find((a) => a.decl.id === "claude");
            if (claude?.found) claude.found = { ...claude.found, version: { Ok: "3.0.0" } };
          }}
        >
          <Text style={{ fontSize: type.small.size }}>bump-claude-live</Text>
        </View>
        <View
          testID="upgrade-claude-v2"
          role="button"
          focusable={false}
          onPress={() => {
            const list = storeByMachine.local;
            seededAgents.set(cloneAgents(list));
            sharedAgents.set(seededAgents());
            seededCatalogs.set({ claude: CATALOGS.claude });
            const claude = list.find((a) => a.decl.id === "claude");
            if (claude?.found) claude.found = { ...claude.found, version: { Ok: "3.0.0" } };
            pageKey.set(pageKey() + 1);
          }}
        >
          <Text style={{ fontSize: type.small.size }}>upgrade-v2</Text>
        </View>
        <View
          testID="upgrade-claude-v3"
          role="button"
          focusable={false}
          onPress={() => {
            const list = storeByMachine.local;
            seededAgents.set(cloneAgents(list));
            sharedAgents.set(seededAgents());
            seededCatalogs.set({ claude: { models: [{ id: "claude-3.0.0", name: "Claude 3.0.0" }], current: "claude-3.0.0", levels: [] } });
            const claude = list.find((a) => a.decl.id === "claude");
            if (claude?.found) claude.found = { ...claude.found, version: { Ok: "4.0.0" } };
            pageKey.set(pageKey() + 1);
          }}
        >
          <Text style={{ fontSize: type.small.size }}>upgrade-v3</Text>
        </View>
        <Text testID="poll-errors" accessibilityLabel={String(pollErrors())} style={{ fontSize: type.small.size }}>
          pe:{pollErrors()}
        </Text>
        <Text testID="catalog-calls" accessibilityLabel={String(catalogCalls())} style={{ fontSize: type.small.size }}>
          cc:{catalogCalls()}
        </Text>
        <Text testID="composer-choices" accessibilityLabel={choicesSummary()} style={{ fontSize: type.small.size }}>
          choices:{choicesSummary()}
        </Text>
        <Text testID="local-reads" accessibilityLabel={String(localReads())} style={{ fontSize: type.small.size }}>
          {`reads:${localReads()}`}
        </Text>
        <Text testID="restricted" accessibilityLabel={restricted().join("|")} style={{ fontSize: type.small.size }}>
          restricted:{restricted().join("|")}
        </Text>
      </View>

      <View class="flex-1" style={{ minHeight: 0 }}>
        <SettingsPane
          prefs={prefs}
          machines={machines}
          tab={() => "agents"}
          onBack={phoneBack() ? () => {} : undefined}
          agents={(machineId) => (
            <Each of={[pageKey()]} key={(k) => String(k)}>
              {() => (
                <AgentsPage
                  machineId={machineId}
                  online={machineOnline}
                  onList={onList}
                  onLogin={onLogin}
                  onUpdate={onUpdate}
                  listed={(m) => (m === "local" ? sharedAgents() : null)}
                  catalog={sharedCatalog}
                  pollMs={50}
                />
              )}
            </Each>
          )}
        />
      </View>

      <Composer
        sessionKey={() => "draft"}
        locked={() => false}
        status={() => null}
        goal={() => false}
        swarm={() => false}
        agent={() => null}
        model={() => null}
        workflow={() => null}
        agents={syncedLocal}
        workflows={() => []}
        online={() => true}
        onSend={async () => {}}
        onGoal={() => {}}
      />
    </View>
  );
}

mount(() => <Fixture />);
