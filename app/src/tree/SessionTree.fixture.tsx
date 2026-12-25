import { host, mount, platform, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { DockPanel } from "../panel/DockPanel";
import { DOCK, type PanelMode } from "../panel/model";
import { IconKey } from "../settings/controls";
import type { Session } from "../protocol/Session";
import type { SkippedSession } from "../protocol/SkippedSession";
import { DeleteDialog, type DeleteTarget } from "../session/DeleteDialog";
import { escapeLayer } from "../ui/escape";
import { Input } from "../ui/kit";
import type { ConnState } from "../net/core";
import { MachineCard } from "./MachineCard";
import { renderConnNotice, renderMobileEmptyState } from "./Notice";
import { SessionTree, type TreeControls } from "./SessionTree";
import type { MachineSessions, ThreadSelection, TreeView } from "./model";
import { space, type } from "../ui/tokens";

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
        status: "waiting",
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
        status: "waiting",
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
        status: "waiting",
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

const INBOX: Session[] = [
  session({ id: "ask", title: "Needs approval", permits: ["p1"], active: START - 2 * MIN }),
  session({ id: "plan", dir: "/work/tools", title: "Plan the migration", attention: "plan", active: START - 5 * MIN }),
  session({ id: "fresh", title: "未读回复的会话标题很长很长很长很长很长很长很长很长很长很长", attention: "done", ended: 9, seen: 4, active: START - 8 * MIN }),
  session({ id: "goal", title: "Goal asks", goal: true, progress: { open: 3, done: 2, failed: 0 }, permits: ["p2"], active: START - 3 * MIN }),
  session({ id: "pinme", title: "Pin me", active: START - 20 * MIN, pr: { number: 12, state: "merged", url: "https://github.com/ely/app/pull/12" } }),
  session({ id: "shelf", title: "Old work", archived: true, active: START - 30 * MIN }),
];

/** 40 sessions of one machine whose `online` counts its reads, which every row's styles make. */
const reads = { online: 0 };
const COUNTED = { id: "local", name: "RaidenMei", get online() { return (reads.online++, true); } };

/** Settings' Escape as the app makes it: not from a text field. */
function SettingsEscape(props: { onClose: () => void }) {
  escapeLayer({ close: props.onClose, text: false });
  return null;
}

function Fixture() {
  const mode = signal<"single" | "multi" | "all-offline" | "inbox">("single");
  const inbox = signal(INBOX);
  const updates = signal<string[]>([]);
  const selected = signal<ThreadSelection | null>(null);
  const created = signal({ count: 0, at: "none" });
  const settings = signal(false);
  const dock = signal(false);
  const dockMode = signal<PanelMode>("followup");
  Storage.getItem("scenario").then((v) => {
    if (v === "single" || v === "multi" || v === "all-offline" || v === "inbox") mode.set(v);
  });
  const bumped = signal(false);
  const removed = signal<ReadonlySet<string>>(new Set());
  const deleteTarget = signal<DeleteTarget | null>(null);
  const failDelete = signal(false);
  /** The sessions no change or deletion takes. */
  const refused = signal<string[]>([]);
  host.on<string[]>("refuse", (ids) => refused.set(ids));
  const deletedLog = signal("none");
  host.on("bump", () => bumped.set(true));
  const chrome = signal(false);
  const link = signal<"cloudflare" | "tailscale" | "none" | null>("none");
  const core = signal<ConnState>("open");
  const listed = signal(true);
  host.on<boolean>("card-listed", (v) => listed.set(v));
  const offer = signal<string | null>(null);
  const cardOpened = signal(0);
  const skipped = signal<Record<string, SkippedSession[]>>({});
  host.on<Record<string, SkippedSession[]>>("skipped", (v) => skipped.set(v));
  const skippedMore = signal<Record<string, number>>({});
  host.on<Record<string, number>>("skipped-more", (v) => skippedMore.set(v));
  const down = signal(false);
  host.on<boolean>("down", (v) => down.set(v));
  host.on("chrome", () => chrome.set(true));
  const grid = signal<Session[] | null>(null);
  host.on<Session[]>("grid", (list) => grid.set(list));
  const counted = signal<Session[] | null>(null);
  host.on("counted", () => counted.set(Array.from({ length: 40 }, (_, i) => session({ id: `c${i}`, title: `Counted ${i}`, active: START - i * MIN }))));
  host.on("counted-push", () => counted.set(counted()!.map((s) => (s.id === "c5" ? { ...s, title: "Pushed" } : s))));
  const count = signal("");
  host.on("count", () => count.set(`online:${reads.online}`));
  const probe = signal("");
  host.on<string>("probe", (v) => probe.set(v));
  const newKey = signal("Ctrl+N");
  const numbered = signal(false);
  const view = signal<TreeView>("folders");
  host.on<boolean>("numbered", (v) => numbered.set(v));
  const taken = signal(0);
  host.on<number>("taken", (n) => taken.set(n));
  const side = signal(280);
  host.on<string>("new-key", (v) => newKey.set(v));
  host.on<number>("side", (v) => side.set(v));
  host.on<"cloudflare" | "tailscale" | "none" | null>("card-link", (v) => link.set(v));
  host.on<ConnState>("card-core", (v) => core.set(v));
  host.on<string | null>("card-update", (v) => offer.set(v));
  host.on("remote-pin", () => inbox.set(inbox().map((s) => (s.id === "pinme" ? { ...s, pinned: true, archived: true } : s))));
  host.on<boolean>("fail-delete", (on) => failDelete.set(Boolean(on)));
  let controls: TreeControls | undefined;
  const shows = signal("");
  host.on("ctl-search", () => controls?.search());
  host.on("ctl-rename", () => controls?.rename("local", "pinme"));
  host.on("ctl-shows", () => shows.set(`shows:${controls?.shows("local", "pinme")}`));
  host.on("run-goal", () => inbox.set(inbox().map((s) => (s.id === "goal" ? { ...s, status: "running" as const, permits: [] } : s))));
  host.on("touch-pinme", () => inbox.set(inbox().map((s) => (s.id === "pinme" ? { ...s, rev: s.rev + 1 } : s))));
  const filterRemoved = (list: MachineSessions[]): MachineSessions[] =>
    list.map((m) => ({ ...m, sessions: m.sessions.filter((s) => !removed().has(`${m.machine.id}:${s.id}`)) }));
  const single = (): MachineSessions[] =>
    bumped() ? [{ ...SINGLE[0], sessions: SINGLE[0].sessions.map((s) => (s.id === "older" ? { ...s, active: START + MIN } : s)) }] : SINGLE;
  const machines = () =>
    counted() ? [{ machine: COUNTED, sessions: counted()! }] : grid() ? [{ machine: { id: "local", name: "RaidenMei", online: true }, sessions: grid()! }] : filterRemoved(
      mode() === "multi" ? MULTI : mode() === "all-offline" ? ALL_OFFLINE : mode() === "inbox" ? [{ machine: { id: "local", name: "RaidenMei", online: true }, sessions: inbox() }] : single(),
    );
  const confirmDelete = async (target: DeleteTarget) => {
    if (failDelete() || refused().includes(target.session.id)) throw new Error("delete failed");
    const key = `${target.machine}:${target.session.id}`;
    const next = new Set(removed());
    next.add(key);
    removed.set(next);
    deletedLog.set(key);
    if (selected()?.machine === target.machine && selected()?.session === target.session.id) selected.set(null);
  };
  return (
    <View class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: side(), paddingHorizontal: space(2), paddingVertical: space(4), borderRightWidth: 1 }}>
        <SessionTree
          machines={machines}
          selected={selected}
          onSelect={(next) => selected.set(next)}
          onNew={(at) => {
            selected.set(null);
            created.set({ count: created().count + 1, at: at ? `${at.machine}:${at.dir}` : "none" });
          }}
          onDelete={platform.desktop ? (target) => deleteTarget.set(target) : undefined}
          onUpdate={async (target, change) => {
            updates.set([...updates(), `${target.session}:${JSON.stringify(change)}`]);
            if (refused().includes(target.session)) throw new Error("machine offline");
            if (change.title === "boom") throw new Error("a title has 1 to 80 characters, not 0");
            inbox.set(inbox().map((s) => (s.id === target.session ? { ...s, ...change } : s)));
          }}
          emptyState={platform.desktop ? undefined : () => renderMobileEmptyState({ state: "open", onlineCount: 1, onOpenConnection: () => {}, onRetry: () => {}, onNewSession: () => created.set({ count: created().count + 1, at: "none" }) })}
          onSettings={() => settings.set(!settings())}
          settingsOpen={settings}
          numbered={numbered}
          view={{ now: view, set: (v) => view.set(v) }}
          taken={(n) => n === taken()}
          controls={(c) => (controls = c)}
          newKey={chrome() ? newKey : undefined}
          notice={() => (down() ? renderConnNotice({ desktop: true, state: "reconnecting", tailscaleExpired: false, onOpenConnection: () => {} }) : null)}
          skipped={() => machines().map(({ machine }) => ({ machine, sessions: skipped()[machine.id] ?? [], more: skippedMore()[machine.id] ?? 0 }))}
          automations={chrome() ? { open: () => false, onOpen: () => {}, unread: () => false, running: () => false, count: () => 3 } : undefined}
          footer={chrome() ? () => <MachineCard name={() => "RaidenMei"} link={link} core={core} listed={listed} update={offer} onOpen={() => cardOpened.set(cardOpened() + 1)} /> : undefined}
        />
      </View>
      <View class="flex-1" style={{ padding: space(4), gap: space(2) }}>
        <IconKey testID="panel-toggle" glyph="panelRight" label="Panel" onPress={() => dock.set(!dock())} />
        <Text testID="sel" class="text-foreground">{selected() ? `${selected()!.machine}:${selected()!.session}:${selected()!.thread}` : "none"}</Text>
        <Text testID="new-count" class="text-foreground">{`new:${created().count}:${created().at}`}</Text>
        <Text testID="deleted" class="text-foreground">{`deleted:${deletedLog()}`}</Text>
        <Text testID="settings" class="text-foreground">{`settings:${settings()}`}</Text>
        <Text testID="updates" class="text-foreground">{`updates:${updates().join("|")}`}</Text>
        <Text testID="count">{count()}</Text>
        <Text testID="shows" class="text-foreground">{shows()}</Text>
        <Text testID="card-opened" class="text-foreground">{`card:${cardOpened()}`}</Text>
        <View style={{ flexDirection: "row" }}>
          <Text testID="line-probe" class="text-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, flexShrink: 0 }}>
            {probe()}
          </Text>
        </View>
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
