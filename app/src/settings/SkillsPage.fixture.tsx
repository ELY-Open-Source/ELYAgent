import { host, mount, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { machineCatalogs } from "../net/catalog";
import { Failed, type Core } from "../net/core";
import type { SkillEntry } from "../protocol/SkillEntry";
import type { SkillSwitch } from "../protocol/SkillSwitch";
import { createMachineRpc } from "../session/actions";
import { SkillsPage } from "./SkillsPage";

const skill = (name: string, path: string, folder: string | null, description: string, extra: Partial<SkillEntry> = {}): SkillEntry => ({ name, description, path, folder, enabled: true, ...extra });
const LOCAL = [
  skill("broken", "/home/me/.agents/skills/broken", null, "", { problem: "SKILL.md has no name" }),
  skill("review", "/home/me/.agents/skills/review", null, "Review a diff"),
  skill("lint", "/work/api/.agents/skills/lint", "/work/api", "Lint the API"),
  skill("deploy", "/work/app/.agents/skills/deploy", "/work/app", "Ship the app to staging, then to production after the checks pass, and post the release notes with links to every change since the last version", { enabled: false }),
  skill("review", "/work/app/.agents/skills/review", "/work/app", "Review with the app's rules"),
];

/** The skills page, scrolling as settings holds it, over the app's own machine calls and a fake Core that reads the list when asked and switches a name in every folder, as Core does: host `offline` drops the link (pending calls fail at once, as in `core.ts`, while Core still finishes what it took), `online` brings it back, `fail` fails the next switch, `fail-list` the next list, `hold` keeps Core's work until `release` (all) or `release-one` (the latest), `added` adds a skill on disk, `claude-none` empties Claude Code's skills, `no-agents` disables every agent, `agents-loading` and `agents-failed` leave them unknown while they are read and after that failed, `many` enables ten agents, `claude-off` disables Claude Code, `none` empties the machine, `remote`/`local` switch machines, `hide`/`show` leave and reopen the page. */
function App() {
  const local = signal<SkillEntry[]>(LOCAL);
  const remote = signal<SkillEntry[]>([skill("far", "/home/far/.agents/skills/far", null, "Far away"), skill("review", "/home/far/.agents/skills/review", null, "Far review")]);
  const store = (id: string) => (id === "remote" ? remote : local);
  const claude = signal<SkillEntry[]>([skill("draw", "/home/me/.claude/skills/draw", null, "Draw a diagram")]);
  const agents = signal<{ id: string; name: string }[] | null>([{ id: "codex", name: "Codex" }, { id: "claude", name: "Claude Code" }]);
  const machine = signal("local");
  const up = signal(true);
  const shown = signal(true);
  const log = signal<string[]>([]);
  const note = (s: string) => log.set([...log(), s]);
  let failSwitch = false;
  let failList = false;
  let holding = false;
  let held: (() => void)[] = [];
  let dropping: ((e: Error) => void)[] = [];
  const later = (run: () => void) => (holding ? held.push(run) : run());
  host.on("offline", () => {
    up.set(false);
    const all = dropping;
    dropping = [];
    for (const drop of all) drop(new Error("core: connection closed"));
  });
  host.on("online", () => up.set(true));
  host.on("fail", () => (failSwitch = true));
  host.on("fail-list", () => (failList = true));
  host.on("hold", () => (holding = true));
  host.on("release", () => {
    holding = false;
    const all = held;
    held = [];
    for (const r of all) r();
  });
  host.on("release-one", () => held.pop()?.());
  host.on("added", () => local.set([...local(), skill("new", "/work/app/.agents/skills/new", "/work/app", "Fresh")]));
  host.on("none", () => local.set([]));
  host.on("remote", () => machine.set("remote"));
  host.on("local", () => machine.set("local"));
  host.on("hide", () => shown.set(false));
  host.on("show", () => shown.set(true));
  host.on("claude-none", () => claude.set([]));
  host.on("no-agents", () => agents.set([]));
  const agentsFailed = signal(false);
  host.on("agents-loading", () => (agentsFailed.set(false), agents.set(null)));
  host.on("agents-failed", () => (agentsFailed.set(true), agents.set(null)));
  host.on("many", () => agents.set(["claude", "codex", "gemini", "qwen", "kimi", "opencode", "goose", "cursor", "copilot", "droid"].map((id) => ({ id, name: `${id} agent long name` }))));
  host.on("claude-off", () => agents.set([{ id: "codex", name: "Codex" }]));

  const core = (id: string) =>
    ({
      call: (method: string, params: SkillSwitch) =>
        new Promise((resolve, reject) => {
          dropping.push(reject);
          if (method === "skills.list") {
            const read = params.agent === "claude" ? claude() : store(id)();
            return later(() => {
              note(params.agent === "claude" ? `list:${id}:claude` : `list:${id}`);
              if (!failList) return resolve({ skills: read, more: false });
              failList = false;
              reject(new Failed({ kind: "io", message: "read skills.json: denied" }));
            });
          }
          later(() => {
            note(`switch:${id}:${params.name}:${params.enabled}`);
            if (failSwitch) {
              failSwitch = false;
              return reject(new Failed({ kind: "io", message: "write skills.json: disk full" }));
            }
            store(id).set(store(id)().map((s) => (s.name === params.name ? { ...s, enabled: params.enabled } : s)));
            resolve(null);
          });
        }),
    }) as unknown as Core;
  const cores = { local: core("local"), remote: core("remote") } as Record<string, Core>;
  const rpc = createMachineRpc((id) => (up() && id ? (cores[id] ?? null) : null), {} as ReturnType<typeof machineCatalogs>);

  return (
    <View class="bg-background" style={{ flex: 1, padding: 16, gap: 8 }}>
      <Scroll testID="settings-scroll" keyboardShouldPersistTaps="handled" class="flex-1" style={{ minHeight: 0 }}>
        {shown() ? <SkillsPage machineId={machine} agents={agents} agentsFailed={agentsFailed} online={() => up()} onList={rpc.listAllSkills} onSwitch={rpc.switchSkill} switching={rpc.skillsSwitching} failure={rpc.skillsFailure} /> : null}
      </Scroll>
      <Text testID="log">{`log:${log().join("|")}`}</Text>
    </View>
  );
}

mount(() => (
  <Window id="main" title="Skills">
    <App />
  </Window>
));
