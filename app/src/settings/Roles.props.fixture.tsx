import { host, mount, signal, Text, View } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Workflow } from "../protocol/Workflow";
import { WorkflowsPage } from "./WorkflowsPage";

const AGENTS: AgentInfo[] = [{ decl: { id: "codex", name: "Codex", detect: "codex", command: ["codex"] }, builtin: true, found: null, enabled: { on: true, models: ["gpt"], manual: [] }, checks: null, fit: "worker", checking: false, login: false }];
const WORKFLOWS: Workflow[] = [{ name: "ely", roles: [{ name: "dev", agent: "codex", model: "gpt", level: null }], prompt: "", default: true, builtin: true }];

/** The workflows page on one of two machines (host `machine`): workflows list at once, every agents list waits for `settle`, and each machine's last good lists are cached as the app keeps them. */
function Fixture() {
  const machine = signal("a");
  const calls = signal<string[]>([]);
  const held: ((ok: boolean) => void)[] = [];
  /** What was answered, in order. */
  const answers = signal<{ i: number; ok: boolean }[]>([]);
  const cache = { agents: new Map<string, AgentInfo[]>(), workflows: new Map<string, Workflow[]>() };
  host.on<string>("machine", (m) => machine.set(m));
  host.on<{ i: number; ok: boolean }>("settle", ({ i, ok }) => held[i](ok));
  const listAgents = (m: string) =>
    new Promise<Agents>((done, fail) => {
      const i = held.length;
      held.push((ok) => {
        answers.set([...answers(), { i, ok }]);
        if (!ok) return fail(new Error("list failed"));
        if (calls().lastIndexOf(m) === i) cache.agents.set(m, AGENTS);
        done({ agents: AGENTS, catalog: null });
      });
      calls.set([...calls(), m]);
    });
  const refuse = () => Promise.reject(new Error("refused"));
  return (
    <View class="flex-1 bg-background">
      <Text testID="calls" accessibilityLabel={calls().join(",")}>calls</Text>
      <Text testID="answers" accessibilityLabel={JSON.stringify(answers())}>answers</Text>
      <WorkflowsPage
        machineId={machine}
        online={() => true}
        onListWorkflows={async (m) => {
          cache.workflows.set(m, WORKFLOWS);
          return WORKFLOWS;
        }}
        onListAgents={listAgents}
        initialWorkflows={(m) => cache.workflows.get(m) ?? []}
        initialAgents={(m) => cache.agents.get(m) ?? []}
        catalog={() => null}
        onSave={refuse}
        onDelete={refuse}
      />
    </View>
  );
}

mount(() => <Fixture />);
