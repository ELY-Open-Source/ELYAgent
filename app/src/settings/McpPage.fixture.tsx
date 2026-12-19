import { host, mount, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { McpEntry } from "../protocol/McpEntry";
import type { McpList } from "../protocol/McpList";
import type { McpCheck } from "../protocol/McpCheck";
import type { McpSave } from "../protocol/McpSave";
import type { McpServer } from "../protocol/McpServer";
import { MASK } from "./mcp";
import { McpPage } from "./McpPage";

const ENV: Record<string, string> = { HOME: "/home/me" };
const only = (v: string) => /^(\$\{[A-Za-z_][A-Za-z0-9_]*\})+$/.test(v);
const names = (v: string) => [...v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]);
const caps = (http: boolean, sse: boolean) => ({ resume: false, fork: false, image: false, resource: false, http, sse, modes: [], auth: [] });
const agent = (id: string, name: string, on: boolean, c?: ReturnType<typeof caps>): AgentInfo => ({
  decl: { id, name, detect: id, command: [id] },
  builtin: true,
  found: { id, path: `/bin/${id}`, version: { Ok: "1" } },
  enabled: { on, models: [], manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
  ...(c ? { caps: c } : {}),
});
const AGENTS = [agent("claude", "Claude Code", true, caps(true, true)), agent("codex", "Codex", true, caps(true, false)), agent("gem", "Gemini CLI", true, caps(false, false)), agent("off", "Off Agent", false, caps(false, false)), agent("new", "New Agent", true)];

/** The MCP page, scrolling as settings holds it, over a fake Core that masks literals as Core does: host `offline`/`online` move the machine, `fail` makes saves fail, `hold` keeps checks, lists and saves pending until `release` (all) or `release-one` (the latest), `elsewhere` changes `github` and adds `extra` as another client would, `remote` and `local` switch machines, `env` gives Core `GH_HOST` as a restart would, the file unchanged; `stored` shows what the fake Core keeps. */
function App() {
  const local = signal<Record<string, McpServer>>({
    github: { command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: "secret", HOST: "${GH_HOST}" } },
    docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer key" }, disabled: true },
    events: { type: "sse", url: "https://e.example/sse" },
    ely: { command: "mine" },
  });
  const remote = signal<Record<string, McpServer>>({ far: { command: "far" } });
  const store = (id: string) => (id === "remote" ? remote : local);
  /** The revision of each fake file: it moves with every write, as Core's hash of the bytes does. */
  const revs: Record<string, number> = { local: 1, remote: 1 };
  const write = (id: string, next: Record<string, McpServer>) => {
    revs[id] = (revs[id] ?? 0) + 1;
    store(id).set(next);
  };
  const vars: Record<string, string> = { ...ENV };
  const machine = signal("local");
  const up = signal(true);
  const failing = signal(false);
  const holding = signal(false);
  const log = signal<string[]>([]);
  const note = (s: string) => log.set([...log(), s]);
  let held: (() => void)[] = [];
  const later = (run: () => void) => (holding() ? held.push(run) : run());
  host.on("offline", () => up.set(false));
  host.on("online", () => up.set(true));
  host.on("fail", () => failing.set(true));
  host.on("hold", () => holding.set(true));
  host.on("release", () => {
    holding.set(false);
    const all = held;
    held = [];
    for (const r of all) r();
  });
  host.on("release-one", () => held.pop()?.());
  host.on("elsewhere", () => write("local", { ...local(), github: { command: "other" }, extra: { command: "x" } }));
  host.on("remote", () => machine.set("remote"));
  host.on("local", () => machine.set("local"));
  host.on("env", () => (vars.GH_HOST = "gh.example"));

  const list = (id: string): McpList => ({ servers: entries(id), revision: `r${revs[id]}` });
  const entries = (id: string): McpEntry[] =>
    Object.entries(store(id)()).map(([name, server]) => {
      const mask = (m?: Record<string, string>) => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, only(v) ? v : MASK])) : m);
      const shown: McpServer = { ...server, ...(server.env ? { env: mask(server.env) } : {}), ...(server.headers ? { headers: mask(server.headers) } : {}) };
      const all = [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {}), server.url ?? "", server.command ?? "", ...(server.args ?? [])].flatMap(names);
      const missing = [...new Set(all.filter((n) => !(n in vars)))];
      return { name, server: shown, ...(missing.length ? { missing } : {}) };
    });
  const save = (id: string, req: McpSave) =>
    new Promise<McpList>((resolve, reject) =>
      later(() => {
        const next = req.servers;
        note(`save:${id}:${Object.keys(next.mcpServers).join(",")}`);
        if (failing()) return reject(new Failed({ kind: "io", message: "write mcp.json: disk full" }));
        if (req.revision !== `r${revs[id]}`) return reject(new Failed({ kind: "mcp_changed", message: "mcp.json changed since it was read" }));
        const old = store(id)();
        const kept: Record<string, McpServer> = {};
        try {
          for (const [name, s] of Object.entries(next.mcpServers)) {
            const back = (field: "env" | "headers") => {
              const m = s[field];
              if (!m) return m;
              return Object.fromEntries(
                Object.entries(m).map(([k, v]) => {
                  if (v !== MASK) return [k, v];
                  const was = old[name]?.[field]?.[k];
                  if (was === undefined) throw new Failed({ kind: "invalid", message: `${name}: ${field}.${k} is masked but has no saved value` });
                  return [k, was];
                }),
              );
            };
            kept[name] = { ...s, ...(s.env ? { env: back("env") } : {}), ...(s.headers ? { headers: back("headers") } : {}) };
          }
        } catch (e) {
          return reject(e);
        }
        write(id, kept);
        resolve(list(id));
      }),
    );
  const check = (id: string, req: McpCheck) =>
    new Promise<{ tools: string[] }>((resolve, reject) => {
      const name = req.name;
      const server = store(id)()[name];
      const stale = req.revision !== `r${revs[id]}`;
      later(() => {
        note(`check:${name}`);
        if (stale) reject(new Failed({ kind: "mcp_changed", message: "mcp.json changed since it was read" }));
        else if (!server) reject(new Failed({ kind: "mcp_not_found", message: `no server ${name}` }));
        else if (server.command === "nope") reject(new Failed({ kind: "mcp_check", message: "spawn nope: program not found\nline two of stderr: exit 127" }));
        else resolve({ tools: Array.from({ length: (server.args ?? []).length + 1 }, (_, i) => `t${i}`) });
      });
    });

  return (
    <View class="bg-background" style={{ flex: 1, padding: 16, gap: 8 }}>
      <Scroll testID="settings-scroll" keyboardShouldPersistTaps="handled" class="flex-1" style={{ minHeight: 0 }}>
        <McpPage
          machineId={machine}
          online={() => up()}
          onList={(id) => new Promise((resolve) => later(() => resolve(list(id))))}
          onSave={save}
          onCheck={check}
          onListAgents={async () => ({ agents: AGENTS, catalog: null })}
        />
      </Scroll>
      <Text testID="log">{`log:${log().join("|")}`}</Text>
      <Text testID="stored">{`stored:${JSON.stringify(store(machine())())}`}</Text>
    </View>
  );
}

mount(() => (
  <Window id="main" title="MCP">
    <App />
  </Window>
));
