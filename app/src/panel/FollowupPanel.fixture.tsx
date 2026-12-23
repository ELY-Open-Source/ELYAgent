import { mount, signal, Storage, Text, View } from "nsh";
import type { SendKey } from "../commands/shortcuts";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Answer } from "../protocol/Answer";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import { space, type } from "../ui/tokens";
import { DockPanel } from "./DockPanel";
import { DOCK, dockMax, dockWidth, type PanelMode } from "./model";
import { FollowupStore, type FollowupPick } from "./followup";
import type { FilesTarget } from "./files";
import { FollowupPanel } from "./FollowupPanel";

const AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["m1", "m2"], manual: [] },
    catalog: { models: [{ id: "m1", name: "Model One" }, { id: "m2", name: "Model Two" }], current: "m1", levels: [] },
    checks: null,
    fit: "worker",
    checking: false,
    login: false,
  },
];
const LEVELS = [{ id: "low", name: "Low" }, { id: "high", name: "High" }];

type Outcome = { ok: Answer } | { fail: ErrorKind; message: string };

const QUEUE: Record<string, Outcome[]> = {
  s1: [
    { ok: { text: "Main loop **holds `lock`**.", tokens: 42 } },
    { ok: { text: "No writes happen.", tokens: null } },
  ],
  s2: [{ fail: "no_fork", message: "no fork" }],
  s3: [
    { fail: "worker_mode_required", message: "no worker mode" },
    { ok: { text: "Worker mode enabled.", tokens: 11 } },
  ],
  s4: [{ fail: "needs_login", message: "Please log in to use Devin" }],
};

function Fixture() {
  const area = signal({ width: 0, height: 0 });
  const mode = signal<PanelMode>("followup");
  const want = signal<number>(DOCK.initial);
  const dock = signal(false);
  const current = signal("s1");
  const online = signal(true);
  const lastAsked = signal("");
  const lastEarlier = signal("");
  const lastPick = signal("");
  const pending = signal(false);
  const sendKey = signal<SendKey | null>(null);
  Storage.getItem("sendKey").then((v) => sendKey.set(v as SendKey | null));
  const store = new FollowupStore();
  const cursors = new Map<string, number>();
  let releasePending: (() => void) | null = null;

  const onAsk = async (target: FilesTarget, question: string, earlier: FollowupTurn[], pick: FollowupPick): Promise<Answer> => {
    const sid = target.session;
    lastPick.set(JSON.stringify(pick));
    lastAsked.set(JSON.stringify({ session: sid, question }));
    lastEarlier.set(JSON.stringify(earlier));
    if (pending()) {
      await new Promise<void>((r) => (releasePending = r));
    }
    const idx = cursors.get(sid) ?? 0;
    cursors.set(sid, idx + 1);
    const list = QUEUE[sid] ?? [];
    const item = list[idx] ?? { ok: { text: `echo:${question}`, tokens: 10 } };
    if ("fail" in item) {
      throw new Failed({ kind: item.fail, message: item.message });
    }
    return item.ok;
  };

  return (
    <View testID="fixture" class="flex-1 bg-background" style={{ position: "relative" }} onLayout={(e) => area.set(e.bounds.size)}>
      <View style={{ flexDirection: "row", padding: space(4), gap: space(3) }}>
        {(["s1", "s2", "s3", "s4", "s5"] as const).map((sid) => (
          <View testID={`pick-${sid}`} role="button" focusable onPress={() => current.set(sid)}>
            <Text class="text-foreground" style={{ fontSize: type.small.size }}>{sid}</Text>
          </View>
        ))}
        <View testID="panel-toggle" role="button" focusable onPress={() => dock.set(!dock())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>panel</Text>
        </View>
        <View testID="toggle-online" role="button" focusable onPress={() => online.set(!online())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{online() ? "online" : "offline"}</Text>
        </View>
        <View testID="toggle-hold" role="button" focusable onPress={() => pending.set(!pending())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{pending() ? "hold" : "fast"}</Text>
        </View>
        <View testID="release-hold" role="button" focusable onPress={() => { releasePending?.(); releasePending = null; }}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>release</Text>
        </View>
        <Text testID="last-asked" accessibilityLabel={lastAsked()} class="text-muted-foreground" style={{ fontSize: type.small.size }}>{lastAsked()}</Text>
        <Text testID="last-earlier" accessibilityLabel={lastEarlier()} class="text-muted-foreground" style={{ fontSize: type.small.size }}>{lastEarlier()}</Text>
        <Text testID="last-pick" accessibilityLabel={lastPick()} class="text-muted-foreground" style={{ fontSize: type.small.size }}>{lastPick()}</Text>
      </View>
      <View class="flex-1 flex-row" style={{ minHeight: 0 }}>
        <View class="flex-1" />
        {dock() ? (
          <DockPanel
            mode={mode}
            onMode={(m) => mode.set(m)}
            width={() => dockWidth(want(), area().width)}
            max={() => dockMax(area().width)}
            onWidth={(w) => want.set(dockWidth(w, area().width))}
            onClose={() => dock.set(false)}
            body={(m) => (m === "followup" ? (
              <FollowupPanel
                target={() => ({ machine: "local", session: current() })}
                store={store}
                online={online}
                forkable={() => (current() === "s5" ? false : null)}
                onAsk={onAsk}
                agents={() => AGENTS}
                agent={() => "claude"}
                model={() => "m1"}
                level={() => (current() === "s1" ? "high" : null)}
                levels={(_, model) => (model === "m2" || current() === "s1" ? LEVELS : [])}
                sendKey={sendKey}
              />
            ) : m === "files" ? (
              <View testID="slot-files">
                <Text class="text-foreground" style={{ fontSize: type.small.size }}>Files</Text>
              </View>
            ) : null)}
          />
        ) : null}
      </View>
    </View>
  );
}

mount(() => <Fixture />);
