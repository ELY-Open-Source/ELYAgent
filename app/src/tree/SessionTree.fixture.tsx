import { mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { Session } from "../protocol/Session";
import { SessionTree } from "./SessionTree";
import type { MachineSessions, ThreadSelection } from "./model";
import { space } from "../ui/tokens";

function session(overrides: Partial<Session> & { id: string; title: string }): Session {
  return {
    dir: "/repo",
    agent: "claude",
    status: "waiting",
    goal: false,
    created: 100,
    active: 100,
    ...overrides,
  };
}

const SINGLE: MachineSessions[] = [
  {
    machine: { id: "local", name: "RaidenMei", online: true },
    sessions: [
      session({
        id: "older",
        title: "Login timeout fix",
        status: "waiting",
        active: 200,
      }),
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
        active: 500,
      }),
      session({
        id: "done-goal-off",
        title: "Upgrade toolchain",
        status: "done",
        goal: false,
        progress: { open: 0, done: 8, failed: 0 },
        active: 100,
      }),
    ],
  },
];

const MULTI: MachineSessions[] = [
  {
    machine: { id: "mac", name: "Mac-M4", online: true },
    sessions: [
      session({
        id: "a",
        title: "Payment callback refactor",
        status: "running",
        goal: true,
        progress: { open: 9, done: 3, failed: 0 },
        workers: [{ role: { name: "reviewer", agent: "codex" } }],
        active: 300,
      }),
    ],
  },
  {
    machine: { id: "linux", name: "Omarchy", online: false },
    sessions: [
      session({
        id: "b",
        title: "Export CSV encoding",
        status: "stuck",
        goal: true,
        progress: { open: 4, done: 5, failed: 0 },
        workers: [{ role: { name: "writer", agent: "agy" } }],
        active: 600,
      }),
    ],
  },
];

const ALL_OFFLINE: MachineSessions[] = [
  {
    machine: { id: "linux", name: "Omarchy", online: false },
    sessions: [session({ id: "off", title: "Offline session", status: "waiting", active: 100 })],
  },
];

function Fixture() {
  const mode = signal<"single" | "multi" | "all-offline">("single");
  const selected = signal<ThreadSelection | null>(null);
  const created = signal(0);
  Storage.getItem("scenario").then((v) => {
    if (v === "single" || v === "multi" || v === "all-offline") mode.set(v);
  });
  const bumped = signal(false);
  Storage.getItem("bump").then((v) => {
    if (v) setTimeout(() => bumped.set(true), Number(v));
  });
  const single = (): MachineSessions[] =>
    bumped() ? [{ ...SINGLE[0], sessions: SINGLE[0].sessions.map((s) => (s.id === "older" ? { ...s, active: 900 } : s)) }] : SINGLE;
  const machines = () => (mode() === "multi" ? MULTI : mode() === "all-offline" ? ALL_OFFLINE : single());
  return (
    <View class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: 280, padding: space(4) }}>
        <SessionTree
          machines={machines}
          selected={selected}
          onSelect={(next) => selected.set(next)}
          onNew={() => created.set(created() + 1)}
        />
      </View>
      <View class="flex-1" style={{ padding: space(4), gap: space(2) }}>
        <Text testID="sel" class="text-foreground">{selected() ? `${selected()!.machine}:${selected()!.session}:${selected()!.thread}` : "none"}</Text>
        <Text testID="new-count" class="text-foreground">{`new:${created()}`}</Text>
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main" title="SessionTree">
    <Fixture />
  </Window>
));
