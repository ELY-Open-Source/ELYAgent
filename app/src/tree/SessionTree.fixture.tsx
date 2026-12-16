import { host, mount, platform, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, type PanelMode } from "../panel/model";
import { IconKey } from "../settings/controls";
import type { Session } from "../protocol/Session";
import { DeleteDialog, type DeleteTarget } from "../session/DeleteDialog";
import { escapeLayer } from "../ui/escape";
import { Input } from "../ui/kit";
import { SessionTree } from "./SessionTree";
import type { MachineSessions, ThreadSelection } from "./model";
import { space } from "../ui/tokens";

const START = Date.now();
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

function session(overrides: Partial<Session> & { id: string; title: string }): Session {
  return {
    dir: "/work/pay",
    agent: "claude",
    status: "waiting",
    goal: false,
    created: START - 10 * HOUR,
    active: START - 10 * HOUR,
    rev: 1,
    ...overrides,
  };
}

const SINGLE: MachineSessions[] = [
  {
    machine: { id: "local", name: "RaidenMei", online: true },
    sessions: [
      session({ id: "older", title: "Login timeout fix", active: START - 30 * SEC }),
      session({
        id: "swarm",
        title: "123456789012345678901234567890",
        status: "running",
        goal: true,
        progress: { open: 26, done: 12, failed: 2 },
        workers: [
          { role: { name: "advisor", agent: "claude" } },
          { role: { name: "reviewer", agent: "codex" } },
        ],
        active: START - 10 * SEC,
      }),
      session({
        id: "done-goal-off",
        dir: "/work/tools",
        title: "Upgrade toolchain",
        status: "done",
        progress: { open: 0, done: 8, failed: 0 },
        active: START - 3 * HOUR,
      }),
      session({ id: "dup", dir: "/play/pay", title: "Pay sandbox", active: START - 50 * HOUR }),
    ],
  },
];

const MULTI: MachineSessions[] = [
  {
    machine: { id: "mac", name: "Mac-M4", online: true },
    sessions: [
      session({
        id: "a",
        dir: "/Users/dev/pay",
        title: "Payment callback refactor",
        status: "running",
        goal: true,
        progress: { open: 9, done: 3, failed: 0 },
        workers: [{ role: { name: "reviewer", agent: "codex" } }],
        active: START - HOUR,
      }),
    ],
  },
  {
    machine: { id: "linux", name: "Omarchy", online: false },
    sessions: [
      session({
        id: "b",
        dir: "/home/dev/csv",
        title: "Export CSV encoding",
        status: "stuck",
        goal: true,
        progress: { open: 4, done: 5, failed: 0 },
        workers: [{ role: { name: "writer", agent: "agy" } }],
        active: START - MIN,
      }),
    ],
  },
];

const ALL_OFFLINE: MachineSessions[] = [
  {
    machine: { id: "linux", name: "Omarchy", online: false },
    sessions: [session({ id: "off", dir: "/home/dev/off", title: "Offline session" })],
  },
];

/** Settings' Escape as the app makes it: not from a text field. */
function SettingsEscape(props: { onClose: () => void }) {
  escapeLayer({ close: props.onClose, text: false });
  return null;
}

function Fixture() {
  const mode = signal<"single" | "multi" | "all-offline">("single");
  const selected = signal<ThreadSelection | null>(null);
  const created = signal({ count: 0, at: "none" });
  const settings = signal(false);
  const dock = signal(false);
  const dockMode = signal<PanelMode>("followup");
  Storage.getItem("scenario").then((v) => {
    if (v === "single" || v === "multi" || v === "all-offline") mode.set(v);
  });
  const bumped = signal(false);
  const removed = signal<ReadonlySet<string>>(new Set());
  const deleteTarget = signal<DeleteTarget | null>(null);
  const failDelete = signal(false);
  const deletedLog = signal("none");
  host.on("bump", () => bumped.set(true));
  host.on<boolean>("fail-delete", (on) => failDelete.set(Boolean(on)));
  const filterRemoved = (list: MachineSessions[]): MachineSessions[] =>
    list.map((m) => ({ ...m, sessions: m.sessions.filter((s) => !removed().has(`${m.machine.id}:${s.id}`)) }));
  const single = (): MachineSessions[] =>
    bumped() ? [{ ...SINGLE[0], sessions: SINGLE[0].sessions.map((s) => (s.id === "older" ? { ...s, active: START + MIN } : s)) }] : SINGLE;
  const machines = () => filterRemoved(mode() === "multi" ? MULTI : mode() === "all-offline" ? ALL_OFFLINE : single());
  const confirmDelete = async (target: DeleteTarget) => {
    if (failDelete()) throw new Error("delete failed");
    const key = `${target.machine}:${target.session.id}`;
    const next = new Set(removed());
    next.add(key);
    removed.set(next);
    deletedLog.set(key);
    if (selected()?.machine === target.machine && selected()?.session === target.session.id) selected.set(null);
  };
  return (
    <View class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: 280, paddingHorizontal: space(2), paddingVertical: space(4) }}>
        <SessionTree
          machines={machines}
          selected={selected}
          onSelect={(next) => selected.set(next)}
          onNew={(at) => {
            selected.set(null);
            created.set({ count: created().count + 1, at: at ? `${at.machine}:${at.dir}` : "none" });
          }}
          onDelete={platform.desktop ? (target) => deleteTarget.set(target) : undefined}
          onSettings={() => settings.set(!settings())}
          settingsOpen={settings}
        />
      </View>
      <View class="flex-1" style={{ padding: space(4), gap: space(2) }}>
        <IconKey testID="panel-toggle" glyph="menu" label="Panel" onPress={() => dock.set(!dock())} />
        <Text testID="sel" class="text-foreground">{selected() ? `${selected()!.machine}:${selected()!.session}:${selected()!.thread}` : "none"}</Text>
        <Text testID="new-count" class="text-foreground">{`new:${created().count}:${created().at}`}</Text>
        <Text testID="deleted" class="text-foreground">{`deleted:${deletedLog()}`}</Text>
        <Text testID="settings" class="text-foreground">{`settings:${settings()}`}</Text>
        <Input testID="note" accessibilityLabel="Note" class="text-foreground" />
        {settings() ? <SettingsEscape onClose={() => settings.set(false)} /> : null}
      </View>
      {dock() ? (
        <DockPanel
          mode={dockMode}
          onMode={(m) => dockMode.set(m)}
          width={() => DOCK.initial}
          max={() => DOCK.initial}
          onWidth={() => {}}
          body={() => <Text class="text-foreground">Follow-up slot</Text>}
          onClose={() => dock.set(false)}
        />
      ) : null}
      <DeleteDialog
        target={deleteTarget}
        online={(id) => machines().some((m) => m.machine.id === id && m.machine.online)}
        onConfirm={confirmDelete}
        onClose={() => deleteTarget.set(null)}
      />
    </View>
  );
}

mount(() => (
  <Window id="main" title="SessionTree">
    <Fixture />
  </Window>
));
