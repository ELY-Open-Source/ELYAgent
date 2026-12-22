import { host, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Composer } from "../composer/Composer";
import { createComposerState } from "../composer/state";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Automation } from "../protocol/Automation";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Session } from "../protocol/Session";
import { IconKey } from "../settings/controls";
import { SessionTree } from "../tree/SessionTree";
import { unread, type MachineSessions, type ThreadSelection } from "../tree/model";
import { AutomationsPage } from "./AutomationsPage";
import { isRun } from "./model";

const START = Date.now();
const HOUR = 3_600_000;
const PLAN = { resume: false, fork: false, image: false, resource: false, modes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }], auth: [] };
const AGENT: AgentInfo = {
  decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
  builtin: true,
  found: { id: "claude", path: "/bin/claude", version: { Ok: "1" } },
  enabled: { on: true, models: ["opus"], manual: [] },
  catalog: { models: [{ id: "opus", name: "Opus 5.5" }], current: "opus", levels: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
  caps: PLAN,
};
const auto = (over: Partial<Automation> & { id: string; name: string }): Automation => ({
  prompt: "run the tests",
  dir: "/work/pay",
  agent: "claude",
  goal: false,
  rule: { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] },
  enabled: true,
  creator: { kind: "person" },
  ...over,
});
const session = (over: Partial<Session> & { id: string }): Session => ({ dir: "/work/pay", agent: "claude", title: over.id, status: "waiting", goal: false, created: START - HOUR, active: START - HOUR, rev: 1, ...over });

/** The sidebar, and the automations page or, while it is closed, an input card, as App shows them: host `run-status` sets the run's status, `run-ended` gives it an unread end, `fail` makes saves fail, `busy` shows the folder busy hint, `draft` moves the draft's folder, `push` sends a new list as a run would, `hold` keeps saves and runs pending until `release`, `run-fail` makes runs fail, `no-agents` empties the agent list as a failed agents.list leaves it, `ok` makes saves succeed again, `plan-saved` saves `a1` with Plan, `no-plan` lists the agent without a plan mode, `offline` takes the machine offline, `crowd` adds two automations every 5 minutes from the next one and two, `pick-run` selects the run as App does from this page and `lit` lights it. */
function App() {
  const entries = signal<AutomationEntry[]>([
    { automation: auto({ id: "a1", name: "Nightly tests" }), next: START + 2 * HOUR },
    { automation: auto({ id: "a2", name: "Triage", rule: { kind: "every", minutes: 30 }, enabled: false, creator: { kind: "session", id: "p" } }), next: null, error: "agent exited" },
  ]);
  const run = signal<Session>(session({ id: "r1", title: "Nightly tests run", automation: "a1" }));
  const up = signal(true);
  const machines = () => [{ machine: { id: "local", name: "RaidenMei", online: up() }, sessions: [session({ id: "p", title: "Plain work" }), run()] }] as MachineSessions[];
  const open = signal(false);
  const creating = signal<string | null>(null);
  const failing = signal(false);
  const busy = signal(false);
  const draftDir = signal("/work/pay");
  host.on("draft", () => draftDir.set("/work/tools"));
  const halted = signal<string | null>(null);
  host.on("halt", (why: string | null) => halted.set(why));
  host.on("push", () => entries.set(entries().map((e) => ({ ...e, next: (e.next ?? START) + HOUR }))));
  const log = signal<string[]>([]);
  const note = (s: string) => log.set([...log(), s]);
  host.on<string>("run-status", (s) => run.set({ ...run(), status: s as Session["status"] }));
  host.on("run-ended", () => run.set({ ...run(), ended: 5, seen: 1 }));
  host.on("fail", () => failing.set(true));
  const muted = signal<ReadonlySet<string>>(new Set());
  host.on("ok", () => failing.set(false));
  host.on("offline", () => up.set(false));
  host.on("crowd", () =>
    entries.set([
      ...entries(),
      ...[1, 2].map((n) => ({ automation: auto({ id: `c${n}`, name: `Crowd ${n}`, rule: { kind: "every", minutes: 5 } }), next: Date.now() + n * 60_000 })),
    ]),
  );
  const picked = signal<ThreadSelection | null>(null);
  const lit = signal(true);
  host.on("pick-run", () => (picked.set({ machine: "local", session: "r1", thread: "main" }), lit.set(false)));
  host.on("lit", () => lit.set(true));
  host.on("plan-saved", () => entries.set(entries().map((e) => (e.automation.id === "a1" ? { ...e, automation: { ...e.automation, permission: "plan" } } : e))));
  const agent = signal(AGENT);
  host.on("no-plan", () => agent.set({ ...AGENT, caps: { ...PLAN, modes: [PLAN.modes[0]] } }));
  host.on("busy", () => busy.set(true));
  const holding = signal(false);
  let release = () => {};
  host.on("hold", () => holding.set(true));
  host.on("release", () => (holding.set(false), release()));
  const wait = () => (holding() ? new Promise<void>((done) => (release = done)) : Promise.resolve());
  const runFails = signal(false);
  host.on("run-fail", () => runFails.set(true));
  const noAgents = signal(false);
  host.on("no-agents", () => noAgents.set(true));
  const save = async (_: string, a: Automation) => {
    note(`save:${a.id || "new"}:${a.name}:${a.enabled}:${JSON.stringify(a.rule)}:${a.agent}/${a.model ?? "-"}:${a.permission}:${a.goal}`);
    await wait();
    if (failing()) throw new Failed({ kind: "invalid", message: "a name is 1 to 100 characters" });
    const saved = { ...a, id: a.id || "a3" };
    const rest = entries().filter((e) => e.automation.id !== saved.id);
    entries.set([...rest, { automation: saved, next: START + HOUR }]);
  };
  const state = createComposerState();
  const isRunHere = (_: string, s: Session) => isRun(s, entries());
  const runs = (pick: (s: Session) => boolean) => machines()[0].sessions.some((s) => isRunHere("local", s) && pick(s));
  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      <View style={{ width: 260 }}>
        <SessionTree
          machines={machines}
          selected={picked}
          lit={lit}
          onSelect={(sel) => (note(`select:${sel.session}`), open.set(false))}
          onNew={() => note("new")}
          automations={{ open, onOpen: () => open.set(true), unread: () => runs(unread), running: () => runs((s) => s.status === "running"), count: () => entries().length }}
          run={isRunHere}
        />
      </View>
      <View style={{ flex: 1 }}>
        <Text testID="log">{`log:${log().join("|")}`}</Text>
        <IconKey testID="automations-new" glyph="plus" label="New automation" onPress={() => creating.set("local")} />
        {open() ? (
          <AutomationsPage
            machines={machines}
            entries={() => entries()}
            failure={() => null}
            halted={() => halted()}
            creating={creating}
            listed={() => (entries().length > 0 || halted() !== null ? machines() : [])}
            onNew={() => () => creating.set("local")}
            agents={() => (noAgents() ? [] : [agent()])}
            loadAgents={(m) => note(`agents:${m}`)}
            agentsMissing={noAgents}
            fresh={() => ({ dir: draftDir(), agent: "claude", model: null, permission: "auto" })}
            list={() => Promise.resolve({ path: "/work", parent: "/", dirs: [], unlisted: null })}
            save={save}
            run={async (_, id) => {
              note(`run:${id}`);
              await wait();
              if (runFails()) throw new Failed({ kind: "dir_busy", message: "folder busy" });
            }}
            remove={async (_, id) => (note(`delete:${id}`), entries.set(entries().filter((e) => e.automation.id !== id)))}
            openRun={(m, s) => (note(`open:${m}:${s}`), open.set(false))}
            mutes={{
              muted: (m, id) => muted().has(`${m}:${id}`),
              mute: async (m, id, on) => {
                note(`mute:${id}:${on}`);
                if (failing()) throw new Error("disk full");
                const next = new Set(muted());
                if (on) next.add(`${m}:${id}`);
                else next.delete(`${m}:${id}`);
                muted.set(next);
              },
            }}
          />
        ) : (
          <Composer
            sessionKey={() => "local:p"}
            state={state}
            locked={() => true}
            status={() => "waiting"}
            goal={() => false}
            swarm={() => false}
            agent={() => "claude"}
            model={() => "opus"}
            workflow={() => null}
            agents={() => [AGENT]}
            workflows={() => []}
            online={() => true}
            onSend={async () => {}}
            onGoal={() => {}}
            error={() => (busy() ? "Failed to send: folder busy" : null)}
            busy={() => (busy() ? { name: "Nightly tests", open: () => note("open:r1") } : null)}
          />
        )}
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main" title="Automations">
    <App />
  </Window>
));
