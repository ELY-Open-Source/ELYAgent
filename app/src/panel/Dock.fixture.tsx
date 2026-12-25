import { host, mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Worker } from "../protocol/Worker";
import { space, type } from "../ui/tokens";
import { ChangesPanel } from "./ChangesPanel";
import { DockPanel } from "./DockPanel";
import { DOCK, dockMax, dockWidth, type PanelMode } from "./model";
import { panelTabs } from "./Tabs";
import { WorkersPanel } from "./WorkersPanel";

const DIFFS: Record<number, string> = {
  1: "diff --git a/src/auth.rs b/src/auth.rs\n--- a/src/auth.rs\n+++ b/src/auth.rs\n@@ -1 +1,2 @@\n fn verify() {}\n+fn login() {}\n",
  2: "",
};

const AGENTS: AgentInfo[] = [
  {
    decl: { id: "codex", name: "Codex", detect: "codex", command: ["codex"] },
    builtin: true,
    found: { id: "codex", path: "/bin/codex", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["gpt-5"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false,
    login: false,
    catalog: { models: [{ id: "gpt-5", name: "GPT 5" }], current: "gpt-5", levels: [] },
  },
];

const WORKERS: Worker[] = [
  { role: { name: "reviewer", agent: "codex", model: "gpt-5" } },
  { role: { name: "writer", agent: "claude" } },
  { role: { name: "migration-compatibility-reviewer-1", agent: "gemini", model: "gemini-2.5-pro" } },
];

function Button(props: { id: string; label: string; onPress: () => void }) {
  return (
    <View testID={props.id} role="button" focusable onPress={props.onPress}>
      <Text class="text-foreground" style={{ fontSize: type.small.size }}>{props.label}</Text>
    </View>
  );
}

function Fixture() {
  const row = signal(0);
  const dock = signal(true);
  const mode = signal<PanelMode>("changes");
  const want = signal<number>(DOCK.initial);
  const turn = signal<number | null>(1);
  const running = signal(false);
  const online = signal(true);
  const more = signal(false);
  const older = signal(0);
  const reads = signal<string[]>([]);
  const workers = signal<Worker[]>(WORKERS);
  const opened = signal<string | null>(null);
  /** The dock's own tab state again, for the underline's place, which a layout does not tell. */
  const probe = panelTabs({ mode, onMode: () => {}, hasWorkers: () => workers().length > 0 });
  const pill = signal("");
  host.on<Worker["state"][]>("states", (list) => workers.set(WORKERS.map((w, i) => ({ ...w, state: list[i] ?? undefined }))));
  const counts = signal<Partial<Record<PanelMode, number>>>({});
  host.on<Partial<Record<PanelMode, number>>>("counts", (v) => counts.set(v));

  const onDiff = async (_: unknown, n: number) => {
    reads.set([...reads(), `${n}:${running()}`]);
    if (n === 3) throw new Failed({ kind: "no_git", message: "not a git work tree" });
    if (n === 4) throw new Failed({ kind: "no_checkpoint", message: "turn 4 has no checkpoint" });
    return { text: DIFFS[n] ?? "" };
  };

  return (
    <View testID="fixture" class="flex-1 bg-background">
      <View style={{ flexDirection: "row", flexWrap: "wrap", padding: space(2), gap: space(3) }}>
        <Button id="toggle-dock" label="dock" onPress={() => dock.set(!dock())} />
        {[1, 2, 3, 4].map((n) => (
          <Button id={`turn-${n}`} label={`t${n}`} onPress={() => turn.set(n)} />
        ))}
        <Button id="turn-none" label="t-" onPress={() => turn.set(null)} />
        <Button id="toggle-running" label={running() ? "running" : "idle"} onPress={() => running.set(!running())} />
        <Button id="toggle-online" label={online() ? "online" : "offline"} onPress={() => online.set(!online())} />
        <Button id="toggle-more" label={more() ? "more" : "all"} onPress={() => more.set(!more())} />
        <Button id="toggle-workers" label={workers().length > 0 ? "workers" : "no workers"} onPress={() => workers.set(workers().length > 0 ? [] : WORKERS)} />
        <Button id="read-pill" label={`pill:${pill()}`} onPress={() => void probe.pill.getValue().then((v) => pill.set(String(v)))} />
        <Text testID="reads" accessibilityLabel={reads().join(",")} style={{ fontSize: type.small.size }}>{reads().join(",")}</Text>
        <Text testID="older" accessibilityLabel={String(older())} style={{ fontSize: type.small.size }}>{String(older())}</Text>
      </View>
      <View testID="row" class="flex-1 flex-row" style={{ minHeight: 0 }} onLayout={(e) => row.set(e.bounds.size.width)}>
        <View class="flex-1" />
        {dock() ? (
          <DockPanel
            mode={mode}
            onMode={(m) => mode.set(m)}
            hasWorkers={() => workers().length > 0}
            counts={(m) => counts()[m] ?? 0}
            width={() => dockWidth(want(), row())}
            max={() => dockMax(row())}
            onWidth={(w) => want.set(dockWidth(w, row()))}
            onClose={() => dock.set(false)}
            body={(m) =>
              m === "changes" ? (
                <ChangesPanel
                  target={() => ({ machine: "local", session: "s1" })}
                  turn={turn}
                  running={running}
                  online={online}
                  onDiff={onDiff}
                  more={more}
                  onOlder={() => {
                    older.set(older() + 1);
                    more.set(false);
                  }}
                  git={<View testID="git-tall" style={{ height: 900 }} />}
                />
              ) : m === "workers" ? (
                <WorkersPanel
                  agents={() => AGENTS}
                  workers={workers}
                  open={opened}
                  online={online}
                  onOpen={(role) => opened.set(role)}
                  onBack={() => opened.set(null)}
                  flow={() => <Text testID="worker-flow">{`flow:${opened()}`}</Text>}
                />
              ) : (
                <Text testID={`slot-${m}`}>{m}</Text>
              )
            }
          />
        ) : null}
      </View>
    </View>
  );
}

mount(() => <Fixture />);
