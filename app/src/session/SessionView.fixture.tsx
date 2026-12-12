import { computed, effect, mount, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Composer } from "../composer/Composer";
import { agentChoices, pickAgent, pickWorkflow } from "../composer/model";
import { Flow } from "../flow/Flow";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Create } from "../protocol/Create";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Workflow } from "../protocol/Workflow";
import { isSelected, type MachineSessions, type ThreadSelection } from "../tree/model";
import { SessionTree } from "../tree/SessionTree";
import { space, type } from "../ui/tokens";
import { backShareId, classifyCreateError, createRequest, pickMachine, titleShareId } from "./model";
import { NewSession, type NewSessionError } from "./NewSession";
import { ThreadHeader } from "./ThreadHeader";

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
];

const WORKFLOWS: Workflow[] = [
  { name: "ely", builtin: true, default: true, roles: [{ name: "main", agent: "claude", model: "opus", level: "medium" }], prompt: "" },
  { name: "fast", builtin: false, default: false, roles: [{ name: "main", agent: "claude", model: "sonnet", level: "low" }], prompt: "" },
];

const INITIAL_MACHINES = (): MachineSessions[] => [
  {
    machine: { id: "off", name: "Offline-Box", online: false },
    sessions: [{ id: "so", dir: "/off/proj", agent: "claude", title: "Offline session", status: "waiting", goal: false, created: 50, active: 50 }],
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
      },
      { id: "s2", dir: "/work/sql", agent: "claude", model: "sonnet", title: "Audit SQL migrations", status: "done", goal: false, created: 300, active: 300 },
      { id: "s3", dir: "/work/pay", agent: "claude", model: "opus", title: "Fix retry queue", status: "waiting", goal: false, created: 100, active: 100 },
    ],
  },
  {
    machine: { id: "m2", name: "Mac-M4", online: true },
    sessions: [{ id: "s4", dir: "/Users/dev/app", agent: "claude", model: "opus", title: "Build iOS archive", status: "running", goal: true, created: 400, active: 400 }],
  },
];

type Draft = {
  machine: string | null;
  owner: string | null;
  dir: string;
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  workflow: string | null;
  error: NewSessionError | null;
  rev: number;
};

type TitleTransition = {
  share: string | null;
  fontSize: number;
};

const freshDraft = (rev: number): Draft => ({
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

function Fixture() {
  const machines = signal<MachineSessions[]>(INITIAL_MACHINES());
  const nav = signal<{ selection: ThreadSelection; share: string | null; fontSize: number; seq: number } | null>(null);
  const selected = () => nav()?.selection ?? null;
  const draft = signal<Draft>(freshDraft(0));
  const creatingRev = signal<number | null>(null);
  const flying = signal<string | null>(null);
  let navSeq = 0;
  const lastCreate = signal<string>("none");
  const eventsBySession = signal<Record<string, ThreadEvent[]>>({});
  let nextCreateError: { kind: ErrorKind; message: string } | null = null;
  let nextLoginStuck = false;
  let holdCreate = false;
  let pendingCreate: { resolve: () => void; reject: (e: { kind: ErrorKind; message: string }) => void } | null = null;
  let seqId = 10;

  const online = () => machines().some((m) => m.machine.online);
  const resolvedMachine = () => pickMachine(machines(), draft().machine);
  const isCreating = () => creatingRev() === draft().rev;
  const isDraft = computed(() => selected() === null);
  const showComposer = computed(() => selected() === null || selected()!.thread === "main");

  effect(() => {
    const cur = resolvedMachine()?.id ?? null;
    if (!cur) return;
    const d = draft();
    if (d.owner !== null && d.owner !== cur) {
      draft.set({ ...d, machine: cur, owner: cur, dir: "", agent: null, model: null, workflow: null, error: null });
    }
  });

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
    draft.set(freshDraft(draft().rev + 1));
  };

  const createSession = async (text: string) => {
    const d = draft();
    const target = resolvedMachine();
    if (!target) throw new Error("no machine");
    const pickedAgent = pickAgent(agentChoices(AGENTS), d.agent, d.model);
    const pickedWorkflow = pickWorkflow(WORKFLOWS, d.workflow);
    const req: Create | null = createRequest({
      dir: d.dir,
      text,
      goal: d.goal,
      swarm: d.swarm,
      agent: pickedAgent?.agent ?? null,
      model: pickedAgent?.model ?? null,
      workflow: pickedWorkflow,
    });
    if (!req) throw new Error("incomplete");
    const reqRev = d.rev;
    creatingRev.set(reqRev);
    draft.set({ ...d, error: null });
    try {
      if (holdCreate) {
        await new Promise<void>((resolve, reject) => {
          pendingCreate = { resolve, reject };
        });
      }
      if (nextCreateError) {
        const err = nextCreateError;
        nextCreateError = null;
        throw err;
      }
      lastCreate.set(JSON.stringify({ machine: target.id, req }));
      const loginFail = nextLoginStuck;
      nextLoginStuck = false;
      const created: Session = {
        id: `created-${++seqId}`,
        dir: req.dir,
        agent: req.agent ?? "claude",
        model: req.model ?? "opus",
        workflow: req.workflow ?? null,
        title: text.trim().slice(0, 30),
        status: loginFail ? "stuck" : "running",
        goal: req.goal,
        created: 900 + seqId,
        active: 900 + seqId,
      };
      if (loginFail) {
        eventsBySession.set({
          ...eventsBySession(),
          [`${created.id}:main`]: [
            { seq: 1, at: 1, type: "user", text },
            { seq: 2, at: 2, type: "error", kind: "needs_login", message: "Authentication required" },
            { seq: 3, at: 3, type: "status", status: "stuck" },
          ],
        });
      }
      machines.set(
        machines().map((m) => (m.machine.id === target.id ? { ...m, sessions: [created, ...m.sessions] } : m)),
      );
      if (selected() === null && draft().rev === reqRev) {
        draft.set(freshDraft(draft().rev + 1));
        pick({ machine: target.id, session: created.id, thread: "main" });
      }
    } catch (e) {
      const err = e as { kind?: ErrorKind; message?: string };
      if (draft().rev === reqRev) {
        const classified = classifyCreateError(err.kind ?? null, err.message ?? null);
        const message = classified.raw ?? t(classified.key ?? "new.error.failed");
        draft.set({ ...draft(), error: { field: classified.field, message } });
      }
      throw e;
    } finally {
      if (creatingRev() === reqRev) creatingRev.set(null);
    }
  };

  return (
    <View testID="fixture" class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: 280, padding: space(4), gap: space(2) }}>
        <SessionTree machines={machines} selected={selected} onSelect={pickFromTree} onNew={leave} flying={flying} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(1) }}>
          <View testID="btn-hold" role="button" onPress={() => (holdCreate = true)}>
            <Text style={{ fontSize: 10 }}>hold</Text>
          </View>
          <View testID="btn-resolve" role="button" onPress={() => { holdCreate = false; pendingCreate?.resolve(); pendingCreate = null; }}>
            <Text style={{ fontSize: 10 }}>ok</Text>
          </View>
          <View testID="btn-reject-busy" role="button" onPress={() => { holdCreate = false; pendingCreate?.reject({ kind: "dir_busy", message: "busy" }); pendingCreate = null; }}>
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
          <View
            testID="btn-only-m2"
            role="button"
            onPress={() => machines.set(machines().map((m) => ({ ...m, machine: { ...m.machine, online: m.machine.id === "m2" } })))}
          >
            <Text style={{ fontSize: 10 }}>m2on</Text>
          </View>
        </View>
        <Text testID="status-create" style={{ fontSize: 10 }}>{`created:${lastCreate()}`}</Text>
        <Text testID="status-flying" style={{ fontSize: 10 }}>{`flying:${flying() ?? "none"}`}</Text>
      </View>
      <View testID="thread" class="flex-1" style={{ zIndex: flying() !== null ? 2 : 0 }}>
        {isDraft() ? (
          <NewSession
            machines={machines}
            machine={() => draft().machine}
            dir={() => draft().dir}
            error={() => draft().error}
            online={online}
            busy={isCreating}
            onMachine={(id) => draft.set({ ...draft(), machine: id, owner: id, dir: "", agent: null, model: null, workflow: null, error: null })}
            onDir={(dir) => draft.set({ ...draft(), owner: resolvedMachine()?.id ?? draft().owner, dir, error: null })}
          />
        ) : (
          <View class="flex-1">
            <ThreadHeader
              transitionKey={() => {
                const cur = nav();
                return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : "";
              }}
              shareKey={() => nav()?.share ?? null}
              originFontSize={() => nav()?.fontSize ?? type.title.size}
              title={() => {
                const cur = selected();
                if (!cur) return "";
                return cur.thread === "main" ? (currentSession()?.title ?? "") : cur.thread;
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
              <Flow
                events={currentEvents}
                status={() => (selected()?.thread === "main" ? (currentSession()?.status ?? null) : null)}
                onOpen={(role) => pick({ ...selected()!, thread: role })}
                online={online}
                onContinue={() => {}}
                onOlder={async () => {}}
                more={() => false}
              />
            </View>
          </View>
        )}
        {showComposer() ? (
          <Composer
            sessionKey={() => selected()?.session ?? `new:${draft().rev}`}
            locked={() => selected() !== null}
            status={() => (selected()?.thread === "main" ? (currentSession()?.status ?? null) : null)}
            goal={() => (selected() ? (currentSession()?.goal ?? false) : draft().goal)}
            swarm={() => (selected() ? currentSession()?.workflow != null : draft().swarm)}
            agent={() => (selected() ? (currentSession()?.agent ?? null) : draft().agent)}
            model={() => (selected() ? (currentSession()?.model ?? null) : draft().model)}
            workflow={() => (selected() ? (currentSession()?.workflow ?? null) : draft().workflow)}
            agents={() => AGENTS}
            workflows={() => WORKFLOWS}
            online={online}
            canSubmit={() => (selected() !== null ? true : online() && resolvedMachine() !== null && draft().dir.trim().length > 0 && !isCreating())}
            onSend={async (text) => {
              if (selected() === null) await createSession(text);
            }}
            onGoal={(on) => {
              if (selected() === null) draft.set({ ...draft(), goal: on });
            }}
            onSwarm={(on) => draft.set({ ...draft(), swarm: on, error: null })}
            onAgent={(a, m) => draft.set({ ...draft(), agent: a, model: m, error: null })}
            onWorkflow={(w) => draft.set({ ...draft(), workflow: w, error: null })}
          />
        ) : null}
      </View>
    </View>
  );
}

mount(() => <Fixture />);
