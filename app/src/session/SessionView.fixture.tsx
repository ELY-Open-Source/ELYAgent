import { computed, host, mount, platform, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { caret, Composer } from "../composer/Composer";
import { cachedLevelsFor } from "../composer/model";
import { Flow } from "../flow/Flow";
import type { Catalog } from "../net/catalog";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Dir } from "../protocol/Dir";
import type { Dirs } from "../protocol/Dirs";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Workflow } from "../protocol/Workflow";
import { isSelected, type MachineSessions, type ThreadSelection } from "../tree/model";
import { SessionTree } from "../tree/SessionTree";
import { isCompactHeight, space, type } from "../ui/tokens";
import { newDraft } from "./draft";
import { backShareId, folderName, titleShareId } from "./model";
import { NewSession } from "./NewSession";
import { ThreadHeader } from "./ThreadHeader";

const AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus", "sonnet"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  },
];

const WORKFLOWS: Workflow[] = [
  { name: "ely", builtin: true, default: true, roles: [{ name: "main", agent: "claude", model: "opus", level: "medium" }], prompt: "" },
  { name: "fast", builtin: false, default: false, roles: [{ name: "main", agent: "claude", model: "sonnet", level: "low" }], prompt: "" },
];

const INITIAL_MACHINES = (): MachineSessions[] => [
  {
    machine: { id: "off", name: "Offline-Box", online: false },
    sessions: [{ id: "so", dir: "/off/proj", agent: "claude", title: "Offline session", status: "waiting", goal: false, created: 50, active: 50, rev: 1 }],
  },
  {
    machine: { id: "m1", name: "Workstation", online: true },
    sessions: [
      {
        id: "s1",
        dir: "/work/pay",
        agent: "claude",
        model: "opus",
        workflow: "ely",
        title: "Refactor payment callback",
        status: "waiting",
        goal: false,
        workers: [
          { role: { name: "advisor", agent: "claude", model: "opus", level: "medium" } },
          { role: { name: "reviewer", agent: "claude", model: "sonnet", level: "high" } },
        ],
        created: 500,
        active: 500,
        rev: 1,
      },
      { id: "s2", dir: "/work/sql", agent: "claude", model: "sonnet", title: "Audit SQL migrations", status: "done", goal: false, created: 300, active: 300, rev: 1 },
      { id: "s3", dir: "/work/pay", agent: "claude", model: "opus", title: "Fix retry queue", status: "waiting", goal: false, created: 100, active: 100, rev: 1 },
    ],
  },
  {
    machine: { id: "m2", name: "Mac-M4", online: true },
    sessions: [{ id: "s4", dir: "/Users/dev/app", agent: "claude", model: "opus", title: "Build iOS archive", status: "running", goal: true, created: 400, active: 400, rev: 1 }],
  },
  { machine: { id: "m3", name: "Linux-Box", online: true }, sessions: [] },
];

/** The reviewer Worker's thread in s1, its latest reply last (acceptance 23). */
const REVIEWER: ThreadEvent[] = [
  { seq: 1, at: 1, type: "user", text: "Review the callback change." },
  { seq: 2, at: 2, type: "text", text: "Two retries lack a timeout." },
];

const HOME = "C:\\Users\\dev";
/** A folder name too long for the folder button. */
const LONG = "customer-portal-redesign-2026-migration-staging";
const sub = (parent: string, names: string[]) => names.map((name) => ({ name, path: `${parent}${parent.endsWith("\\") ? "" : "\\"}${name}` }));
const listing = (path: string, parent: string | null, dirs: Dir[], unlisted: ErrorKind | null = null): Dirs => ({ path, parent, dirs, unlisted });

/** Each machine's folders as `dirs.list` answers them, from its home; a folder not here is gone (`not_dir`). */
const FOLDERS: Record<string, { home: string; dirs: Record<string, Dirs> }> = {
  m1: {
    home: HOME,
    dirs: {
      "": listing("", null, [{ name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }]),
      "C:\\": listing("C:\\", "", sub("C:\\", ["Users"])),
      "C:\\Users": listing("C:\\Users", "C:\\", [], "too_large"),
      "D:\\": listing("D:\\", "", sub("D:\\", ["gone"])),
      [HOME]: listing(HOME, "C:\\Users", sub(HOME, ["app", "big", "empty", "locked", LONG])),
      [`${HOME}\\${LONG}`]: listing(`${HOME}\\${LONG}`, HOME, sub(`${HOME}\\${LONG}`, ["src"])),
      [`${HOME}\\${LONG}\\src`]: listing(`${HOME}\\${LONG}\\src`, `${HOME}\\${LONG}`, []),
      [`${HOME}\\app`]: listing(`${HOME}\\app`, HOME, sub(`${HOME}\\app`, ["src"])),
      [`${HOME}\\empty`]: listing(`${HOME}\\empty`, HOME, []),
      [`${HOME}\\big`]: listing(`${HOME}\\big`, HOME, [], "too_large"),
      [`${HOME}\\locked`]: listing(`${HOME}\\locked`, HOME, [], "io"),
    },
  },
  m2: {
    home: "/Users/dev",
    dirs: {
      "/Users/dev": listing("/Users/dev", "/Users", [{ name: "a\\b", path: "/Users/dev/a\\b" }]),
      "/Users/dev/a\\b": listing("/Users/dev/a\\b", "/Users/dev", []),
    },
  },
  m3: {
    home: "/home/dev",
    dirs: {
      "/": listing("/", null, [{ name: "home", path: "/home" }]),
      "/home": listing("/home", "/", [], "io"),
      "/home/dev": listing("/home/dev", "/home", [], "too_large"),
    },
  },
};

type TitleTransition = {
  share: string | null;
  fontSize: number;
};

function Fixture() {
  const machines = signal<MachineSessions[]>(INITIAL_MACHINES());
  const agents = signal<AgentInfo[]>(AGENTS);
  const nav = signal<{ selection: ThreadSelection; share: string | null; fontSize: number; seq: number } | null>(null);
  const selected = () => nav()?.selection ?? null;
  const draft = newDraft(machines, () => selected() === null);
  const flying = signal<string | null>(null);
  const agentCatalogs = signal<Record<string, AgentCatalog>>({});
  let navSeq = 0;
  const lastCreate = signal<string>("none");
  const eventsBySession = signal<Record<string, ThreadEvent[]>>({ "s1:reviewer": REVIEWER });
  let nextCreateError: { kind: ErrorKind; message: string } | null = null;
  let nextLoginStuck = false;
  let holdCreate = false;
  let pendingCreate: { resolve: () => void; reject: (e: Failed) => void } | null = null;
  const dirsAsked = signal("none");
  let holdDirs = false;
  let holdPath: string | null = null;
  let releaseDirs: (() => void) | null = null;
  let offlineOnList = false;
  let seqId = 10;

  const online = () => machines().some((m) => m.machine.online);
  const catalog = (): Catalog | null => {
    const id = draft.machine()?.id;
    return id ? { machine: id, agents: agents(), workflows: WORKFLOWS } : null;
  };
  const isDraft = computed(() => selected() === null);
  const showComposer = computed(() => selected() === null || selected()!.thread === "main");

  const only = (id: string) => machines.set(machines().map((m) => ({ ...m, machine: { ...m.machine, online: m.machine.id === id } })));

  const releaseHeld = () => {
    holdDirs = false;
    holdPath = null;
    releaseDirs?.();
    releaseDirs = null;
  };
  /** A test steers the listings with host events while a panel is open, as a press outside would close it. */
  host.on("hold-dirs", () => (holdDirs = true));
  host.on<string>("only", only);
  host.on<string>("dir", (dir) => draft.edit({ dir }));
  host.on<string>("rename", (name) => machines.set(machines().map((m) => (m.machine.id === "m1" ? { ...m, machine: { ...m.machine, name } } : m))));
  host.on("release-dirs", releaseHeld);
  host.on<string>("unreadable", (path) => (FOLDERS.m1.dirs[path] = { ...FOLDERS.m1.dirs[path], dirs: [], unlisted: "io" }));
  host.on<string>("gone", (path) => delete FOLDERS.m1.dirs[path]);
  host.on<{ key: string; catalog: AgentCatalog }>("cache-catalog", ({ key, catalog: cat }) =>
    agentCatalogs.set({ ...agentCatalogs(), [key]: cat }),
  );
  host.on<AgentInfo[]>("set-agents", (list) => agents.set(list));

  const listDirs = async (path: string | null) => {
    const machine = draft.machine()?.id ?? "none";
    dirsAsked.set(`${machine}:${path ?? "home"}`);
    if (offlineOnList) {
      offlineOnList = false;
      void Promise.resolve().then(() => only("m2"));
    }
    const folders = FOLDERS[machine];
    const at = path ?? folders?.home ?? "";
    if (holdDirs || at === holdPath) await new Promise<void>((resolve) => (releaseDirs = resolve));
    const found = folders?.dirs[at];
    if (!found) throw new Failed({ kind: "not_dir", message: `${at} is missing on ${machine}` });
    return found;
  };

  const currentSession = (): Session | null => {
    const cur = selected();
    if (!cur) return null;
    const m = machines().find((x) => x.machine.id === cur.machine);
    return m?.sessions.find((s) => s.id === cur.session) ?? null;
  };

  const currentEvents = (): ThreadEvent[] => {
    const cur = selected();
    if (!cur) return [];
    return eventsBySession()[`${cur.session}:${cur.thread}`] ?? [];
  };

  const pick = (next: ThreadSelection, transition?: TitleTransition) => {
    if (isSelected(selected(), next.machine, next.session, next.thread)) return;
    nav.set({
      selection: next,
      share: transition?.share ?? null,
      fontSize: transition?.fontSize ?? type.title.size,
      seq: ++navSeq,
    });
  };

  const pickFromTree = (next: ThreadSelection) => {
    pick(next, {
      share: titleShareId(next.machine, next.session, next.thread),
      fontSize: next.thread === "main" ? type.body.size : type.small.size,
    });
  };

  const leave = () => {
    nav.set(null);
    flying.set(null);
    draft.reset();
  };

  const input = caret();
  const startNew = (at: { machine: string; dir: string } | null) => {
    const open = selected();
    const dir = currentSession()?.dir;
    const from = at ?? (open && dir ? { machine: open.machine, dir } : null);
    leave();
    if (from) draft.seed(from.machine, from.dir);
    input.focus();
  };

  const lookupAgentCatalog = (machine: string, agent: string) => agentCatalogs()[`${machine}:${agent}`] ?? null;

  const createSession = async (text: string) => {
    const created = await draft.create(
      text,
      catalog(),
      async (machine, req) => {
        if (holdCreate) {
          await new Promise<void>((resolve, reject) => {
            pendingCreate = { resolve, reject };
          });
        }
        if (nextCreateError) {
          const err = nextCreateError;
          nextCreateError = null;
          throw new Failed(err);
        }
        lastCreate.set(JSON.stringify({ machine, req }));
        const loginFail = nextLoginStuck;
        nextLoginStuck = false;
        const session: Session = {
          id: `created-${++seqId}`,
          dir: req.dir,
          agent: req.agent ?? "claude",
          model: req.model ?? "opus",
          level: req.level ?? null,
          workflow: req.workflow ?? null,
          title: text.trim().slice(0, 30),
          status: loginFail ? "stuck" : "running",
          goal: req.goal,
          created: 900 + seqId,
          active: 900 + seqId,
          rev: seqId,
        };
        if (loginFail) {
          eventsBySession.set({
            ...eventsBySession(),
            [`${session.id}:main`]: [
              { seq: 1, at: 1, type: "user", text },
              { seq: 2, at: 2, type: "error", kind: "needs_login", message: "Authentication required" },
              { seq: 3, at: 3, type: "status", status: "stuck" },
            ],
          });
        }
        machines.set(machines().map((m) => (m.machine.id === machine ? { ...m, sessions: [session, ...m.sessions] } : m)));
        return { session, live: true };
      },
      lookupAgentCatalog,
    );
    if (created.current) pick({ machine: created.machine, session: created.session.id, thread: "main" });
  };

  return (
    <View testID="fixture" class="flex-1 flex-row bg-background">
      {platform.desktop ? (
        <View testID="sidebar" style={{ width: 280, padding: space(4), gap: space(2) }}>
        <SessionTree machines={machines} selected={selected} onSelect={pickFromTree} onNew={startNew} flying={flying} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(1) }}>
          <View testID="btn-hold" role="button" onPress={() => (holdCreate = true)}>
            <Text style={{ fontSize: 10 }}>hold</Text>
          </View>
          <View testID="btn-resolve" role="button" onPress={() => { holdCreate = false; pendingCreate?.resolve(); pendingCreate = null; }}>
            <Text style={{ fontSize: 10 }}>ok</Text>
          </View>
          <View testID="btn-reject-busy" role="button" onPress={() => { holdCreate = false; pendingCreate?.reject(new Failed({ kind: "dir_busy", message: "busy" })); pendingCreate = null; }}>
            <Text style={{ fontSize: 10 }}>busy</Text>
          </View>
          <View testID="btn-fail-not-dir" role="button" onPress={() => (nextCreateError = { kind: "not_dir", message: "missing" })}>
            <Text style={{ fontSize: 10 }}>notdir</Text>
          </View>
          <View testID="btn-fail-workflow" role="button" onPress={() => (nextCreateError = { kind: "workflow_not_found", message: "missing" })}>
            <Text style={{ fontSize: 10 }}>nowf</Text>
          </View>
          <View testID="btn-login-stuck" role="button" onPress={() => (nextLoginStuck = true)}>
            <Text style={{ fontSize: 10 }}>login</Text>
          </View>
          <View
            testID="btn-all-offline"
            role="button"
            onPress={() => machines.set(machines().map((m) => ({ ...m, machine: { ...m.machine, online: false } })))}
          >
            <Text style={{ fontSize: 10 }}>alloff</Text>
          </View>
          <View testID="btn-only-m2" role="button" onPress={() => only("m2")}>
            <Text style={{ fontSize: 10 }}>m2on</Text>
          </View>
          <View testID="btn-hold-dirs" role="button" onPress={() => (holdDirs = true)}>
            <Text style={{ fontSize: 10 }}>holddirs</Text>
          </View>
          <View testID="btn-hold-locked" role="button" onPress={() => (holdPath = `${HOME}\\locked`)}>
            <Text style={{ fontSize: 10 }}>holdlocked</Text>
          </View>
          <View testID="btn-release-dirs" role="button" onPress={releaseHeld}>
            <Text style={{ fontSize: 10 }}>dirsok</Text>
          </View>
          <View testID="btn-offline-on-list" role="button" onPress={() => (offlineOnList = true)}>
            <Text style={{ fontSize: 10 }}>offlist</Text>
          </View>
        </View>
        <Text testID="status-dirs" style={{ fontSize: 10 }}>{`dirs:${dirsAsked()}`}</Text>
        <Text testID="status-create" style={{ fontSize: 10 }}>{`created:${lastCreate()}`}</Text>
        <Text testID="status-flying" style={{ fontSize: 10 }}>{`flying:${flying() ?? "none"}`}</Text>
      </View>
      ) : null}
      <View testID="thread" class="flex-1" style={{ zIndex: flying() !== null ? 2 : 0 }}>
        <ThreadHeader
          transitionKey={() => {
            const cur = nav();
            return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : `new:${draft.current().rev}`;
          }}
          draft={isDraft}
          shareKey={() => nav()?.share ?? null}
          originFontSize={() => nav()?.fontSize ?? type.title.size}
          title={() => {
            const cur = selected();
            if (!cur) return t("session.new");
            return cur.thread === "main" ? (currentSession()?.title ?? "") : cur.thread;
          }}
          folder={() => {
            const dir = selected()?.thread === "main" ? currentSession()?.dir : undefined;
            return dir ? folderName(dir) : null;
          }}
          parentTitle={() => {
            const cur = selected();
            if (!cur || cur.thread === "main") return null;
            return currentSession()?.title ?? "";
          }}
          backShareKey={() => {
            const cur = selected();
            return cur && cur.thread !== "main" ? backShareId(cur.machine, cur.session) : null;
          }}
          onBack={() => {
            const cur = selected();
            if (cur && cur.thread !== "main") {
              pick({ ...cur, thread: "main" }, { share: backShareId(cur.machine, cur.session), fontSize: type.small.size });
            }
          }}
          onFlying={(k) => flying.set(k)}
        />
        <View testID="thread-body" class="flex-1">
          {isDraft() ? null : (
            <Flow
              events={currentEvents}
              status={() => (selected()?.thread === "main" ? (currentSession()?.status ?? null) : null)}
              onOpen={(role) => pick({ ...selected()!, thread: role })}
              online={online}
              onContinue={() => {}}
              onOlder={async () => {}}
              more={() => false}
            />
          )}
        </View>
        {showComposer() ? (
          <Composer
            sessionKey={() => selected()?.session ?? `new:${draft.current().rev}`}
            compact={() => isCompactHeight(windowSize().height)}
            locked={() => selected() !== null}
            status={() => (selected()?.thread === "main" ? (currentSession()?.status ?? null) : null)}
            goal={() => (selected() ? (currentSession()?.goal ?? false) : draft.current().goal)}
            swarm={() => (selected() ? currentSession()?.workflow != null : draft.current().swarm)}
            agent={() => (selected() ? (currentSession()?.agent ?? null) : draft.current().agent)}
            model={() => (selected() ? (currentSession()?.model ?? null) : draft.current().model)}
            level={(agent, model) => (selected() ? (currentSession()?.level ?? null) : draft.levelFor(agent ?? null, model ?? null))}
            levels={(agent, model) => {
              const machineId = selected()?.machine ?? draft.machine()?.id ?? null;
              return machineId ? cachedLevelsFor(lookupAgentCatalog(machineId, agent), model) : [];
            }}
            workflow={() => (selected() ? (currentSession()?.workflow ?? null) : draft.current().workflow)}
            agents={agents}
            workflows={() => WORKFLOWS}
            online={online}
            canSubmit={() => selected() !== null || (online() && draft.ready(catalog()))}
            onSend={async (text) => {
              if (selected() === null) await createSession(text);
            }}
            onGoal={(on) => {
              if (selected() === null) draft.goal(on);
            }}
            onSwarm={(swarm) => draft.edit({ swarm })}
            onAgent={(agent, model) => draft.edit({ agent, model })}
            onLevel={(level, levelAgent, levelModel) => draft.edit({ level, levelAgent, levelModel })}
            onWorkflow={(workflow) => draft.edit({ workflow })}
            lead={() =>
              isDraft() ? (
                <NewSession
                  machines={machines}
                  machine={() => draft.current().machine}
                  dir={() => draft.current().dir}
                  online={online}
                  busy={draft.busy}
                  onMachine={draft.choose}
                  onDir={(dir) => draft.edit({ dir })}
                  list={listDirs}
                />
              ) : null
            }
            error={() => (isDraft() ? draft.current().error : null)}
            inputRef={input.ref}
          />
        ) : null}
      </View>
    </View>
  );
}

mount(() => <Fixture />);
