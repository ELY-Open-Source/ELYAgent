import { host, mount, signal, Text, View } from "nsh";
import { machineCatalogs } from "../net/catalog";
import { Failed, type Core } from "../net/core";
import type { AgentChange } from "../protocol/AgentChange";
import type { AgentInfo } from "../protocol/AgentInfo";
import { createMachineRpc } from "../session/actions";
import { AgentsPage } from "./AgentsPage";

const agent = (id: string, builtin: boolean): AgentInfo => ({
  decl: { id, name: id, detect: id, command: [id, "v1"] }, builtin, found: { id, path: `/bin/${id}`, version: { Ok: "1.0.0" } },
  enabled: { on: true, models: [], manual: ["base"] }, checks: null, fit: "worker", checking: false, login: false,
});
/** The one model an agent's catalog holds, named by the declaration and version it was read from. */
const own = (a: AgentInfo) => `${a.decl.command[1]}-${(a.found!.version as { Ok: string }).Ok}`;

/** The agents page over the app's own store and calls: plain lists answer at once, as host `script` says; updates and catalogs wait for `settle`. */
function Fixture() {
  let server = [agent("claude", true), agent("mine", false), agent("other", true)];
  let script: string[] = [];
  const lists = signal(0);
  const opened = signal(0);
  const calls = signal<string[]>([]);
  const held: ((why: string) => void)[] = [];
  const copy = (): AgentInfo[] => JSON.parse(JSON.stringify(server));
  const find = (id: string) => server.find((a) => a.decl.id === id)!;
  const apply = (c: AgentChange) => {
    if (c.op === "enable") find(c.id).enabled.on = c.on;
    if (c.op === "add_model") find(c.agent).enabled.manual.push(c.model);
    if (c.op === "model") find(c.agent).enabled.models = c.on ? [...find(c.agent).enabled.models, c.model] : find(c.agent).enabled.models.filter((m) => m !== c.model);
  };
  /** What was answered, in order: the call, why it failed, and for a catalog the model it holds. */
  const answers = signal<{ i: number; why: string; own: string }[]>([]);
  const wait = (what: string, done: () => unknown, own = "") =>
    new Promise((resolve, reject) => {
      const i = held.length;
      held.push((why) => (answers.set([...answers(), { i, why, own }]), why ? reject(new Failed({ kind: "io", message: why })) : resolve(done())));
      calls.set([...calls(), what]);
    });
  const core = {
    listed: () => true,
    call: async (method: string, params: { catalog?: string } & AgentChange) => {
      if (method === "agents.update") return wait(JSON.stringify(params), () => apply(params));
      if (method !== "agents.list") return [];
      if (params.catalog) {
        const [agents, id] = [copy(), params.catalog];
        const name = own(agents.find((a) => a.decl.id === id)!);
        return wait(`catalog ${id}`, () => ({ agents, catalog: { models: [{ id: name, name }], current: null, levels: [] } }), name);
      }
      lists.set(lists() + 1);
      const how = script.shift();
      if (how === "fail") throw new Failed({ kind: "io", message: "list failed" });
      if (how) find("mine").checking = how === "checking";
      return { agents: copy(), catalog: null };
    },
  } as unknown as Core;
  const coreFor = () => core;
  const catalogs = machineCatalogs(coreFor, () => "m");
  const rpc = createMachineRpc(coreFor, catalogs);
  host.on<string[]>("script", (s) => (script = s));
  host.on<{ i: number; why: string }>("settle", ({ i, why }) => held[i](why));
  host.on<{ id: string; what: "version" | "command" }>("change", ({ id, what }) => {
    const a = find(id);
    if (what === "version") a.found!.version = { Ok: `${Number((a.found!.version as { Ok: string }).Ok[0]) + 1}.0.0` };
    else Object.assign(a, { decl: { ...a.decl, command: [id, `v${Number(a.decl.command[1].slice(1)) + 1}`] }, enabled: { on: true, models: [], manual: ["base"] } });
  });
  host.on("reopen", () => opened.set(opened() + 1));
  host.on<string>("grow", (model) => find("claude").enabled.manual.unshift(model));
  const seen = () => JSON.stringify(catalogs.agents().map((a) => [a.decl.id, a.enabled.on, a.enabled.models, a.enabled.manual, own(a)]));
  return (
    <View class="flex-1 bg-background">
      <Text testID="calls" accessibilityLabel={calls().join("\n")}>calls</Text>
      <Text testID="answers" accessibilityLabel={JSON.stringify(answers())}>answers</Text>
      <Text testID="lists" accessibilityLabel={String(lists())}>lists</Text>
      <Text testID="composer" accessibilityLabel={seen()}>composer</Text>
      <Each of={[opened()]} key={(n) => String(n)}>
        {() => <AgentsPage machineId={() => "m"} online={() => true} onList={rpc.listAgents} onLogin={rpc.loginAgent} onUpdate={rpc.updateAgent} listed={catalogs.listedAgents} catalog={catalogs.agentCatalog} pollMs={1000} />}
      </Each>
    </View>
  );
}

mount(() => <Fixture />);
