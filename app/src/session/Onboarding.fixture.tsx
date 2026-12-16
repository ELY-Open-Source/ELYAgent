import { host, mount, signal, Text, View } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import { Onboarding } from "./Onboarding";

const agent = (id: string, name: string, over: Partial<AgentInfo>): AgentInfo => ({
  decl: { id, name, detect: id, command: [id, "acp"] },
  builtin: true,
  found: { id, path: `/usr/bin/${id}`, version: { Ok: "1.0.0" } },
  enabled: { on: true, models: [], manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
  ...over,
});

const LISTED = [
  agent("claude", "Claude Code", {}),
  agent("codex", "Codex", { login: true }),
  agent("gemini", "Gemini CLI", { enabled: { on: false, models: [], manual: [] } }),
  agent("pi", "Pi", { found: null }),
  agent("kimi", "Kimi", { builtin: false, checks: { stream: { result: "fail" } } as AgentInfo["checks"], caps: { auth: [{ id: "web", name: "Web" }] } as unknown as AgentInfo["caps"] }),
  agent("old", "Old", { fit: "unusable" }),
];

function Fixture() {
  const agents = signal<readonly AgentInfo[] | null>(null);
  const dir = signal("");
  const managed = signal(0);
  const reloads = signal(0);
  const failed = signal(false);
  host.on("list", () => agents.set(LISTED));
  host.on("none", () => agents.set([agent("pi", "Pi", { found: null })]));
  host.on("probing", () => agents.set([agent("new", "New", { found: null, checking: true })]));
  host.on<boolean>("fail", (on) => failed.set(Boolean(on)));
  host.on<string>("dir", (d) => dir.set(d));
  return (
    <View style={{ flex: 1 }}>
      <Text testID="managed">{`managed:${managed()} reloads:${reloads()}`}</Text>
      <Onboarding agents={agents} failed={failed} onReload={() => reloads.set(reloads() + 1)} dir={dir} onManage={() => managed.set(managed() + 1)} />
    </View>
  );
}

mount(() => <Fixture />);
