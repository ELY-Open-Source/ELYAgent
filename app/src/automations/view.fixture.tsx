import { host, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { Core } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import { newDraft } from "../session/draft";
import type { MachineSessions } from "../tree/model";
import { type } from "../ui/tokens";
import { createAutomations } from "./view";

const AGENT: AgentInfo = {
  decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
  builtin: true,
  found: { id: "claude", path: "/bin/claude", version: { Ok: "1" } },
  enabled: { on: true, models: [], manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
};

/** The page as App makes it, over fake cores: `m` answers, host `drop` takes its core away, `offline` and `online` flip it, `second` adds an online machine `l` with no core, `second-core` gives it one whose list failed to load, `second-halted` one whose scheduler is paused, `second-offline` takes it offline, `hold` keeps calls pending until `release`, `leave` and `enter` close and open the page, `agents-fail` fails agents.list while the last list stays cached, `soon` lists one run five minutes away, `probe` shows a text in the inputs' type; the draft is on `m` in `/work/pay` with `claude`. */
function App() {
  const mac = signal(true);
  const second = signal(false);
  const secondUp = signal(true);
  host.on("second-offline", () => secondUp.set(false));
  const machines = () => [{ machine: { id: "m", name: "Mac", online: mac() }, sessions: [] }, ...(second() ? [{ machine: { id: "l", name: "Local", online: secondUp() }, sessions: [] }] : [])] as MachineSessions[];
  host.on("offline", () => mac.set(false));
  host.on("online", () => mac.set(true));
  host.on("second", () => second.set(true));
  const holding = signal(false);
  let release = () => {};
  host.on("hold", () => holding.set(true));
  host.on("release", () => (holding.set(false), release()));
  const failed = signal(false);
  host.on("agents-fail", () => failed.set(true));
  const log = signal<string[]>([]);
  const list = signal<AutomationEntry[]>([]);
  const fake = {
    automations: list,
    automationsError: () => null,
    automationsHalted: () => null,
    call: async (method: string, params: unknown) => {
      log.set([...log(), `${method}:${JSON.stringify(params)}`]);
      if (holding()) await new Promise<void>((done) => (release = done));
      if (method === "automations.save") list.set([{ automation: { ...(params as AutomationEntry["automation"]), id: "a1" }, next: null }]);
    },
  } as unknown as Core;
  const other = signal<Core | null>(null);
  const core = (error: string | null, halted: string | null) => ({ automations: () => [], automationsError: () => error, automationsHalted: () => halted }) as unknown as Core;
  host.on("second-core", () => other.set(core("timed out", null)));
  host.on("second-halted", () => other.set(core(null, "disk full")));
  const up = signal(true);
  host.on("drop", () => up.set(false));
  host.on("soon", () => list.set([{ automation: { id: "s", name: "Soon", prompt: "p", dir: "/work/pay", agent: "claude", goal: false, rule: { kind: "once", at: "2030-01-01T00:00" }, enabled: true, creator: { kind: "person" } }, next: Date.now() + 5 * 60_000 }]));
  host.on("weekly", () => list.set([...list(), { automation: { id: "w", name: "Weekly report", prompt: "p", dir: "/work/reports", agent: "claude", goal: false, rule: { kind: "daily", at: "23:59", days: [1, 2, 3, 4, 5, 6] }, enabled: true, creator: { kind: "session", id: "p" } }, next: null, error: "agent exited" }]));
  const draft = newDraft(machines, () => true);
  draft.choose("m");
  draft.edit({ dir: "/work/pay", agent: "claude" });
  const view = createAutomations({ machines, coreFor: (id) => (id === "m" && up() ? fake : id === "l" ? other() : null), draft: draft.current, listedAgents: () => [AGENT], agentsMissing: failed, fetchAgents: async (id) => log.set([...log(), `agents:${id}`]), openRun: (m, id) => log.set([...log(), `open:${m}:${id}`]) });
  view.show(true);
  host.on("leave", () => view.show(false));
  host.on("enter", () => view.show(true));
  const probe = signal("");
  host.on<string>("probe", (text) => probe.set(text));
  return (
    <View style={{ flex: 1 }}>
      <Text testID="log">{`log:${log().join("|")}`}</Text>
      <View style={{ flexDirection: "row" }}>
        <Text testID="body-probe" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight, flexShrink: 0 }}>
          {probe()}
        </Text>
      </View>
      {view.header()}
      <View style={{ flex: 1 }}>{view.open() ? view.page() : null}</View>
    </View>
  );
}

mount(() => (
  <Window id="main" title="Automations view">
    <App />
  </Window>
));
