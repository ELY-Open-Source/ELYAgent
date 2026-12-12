import { expect, test } from "nsh/test";
import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import { formatProgress, isSelected, selectionExists, sortSessions, statusVariant, treeRows } from "./model";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    dir: "/repo",
    agent: "claude",
    title: "Fix auth",
    status: "waiting",
    goal: false,
    created: 100,
    active: 100,
    ...overrides,
  };
}

test("formatProgress formats Goal counts only when Goal is enabled and progress exists", () => {
  expect(formatProgress(makeSession({ goal: true, progress: { open: 26, done: 12, failed: 2 } }))).toBe("12/40 · 2 [!]");
  expect(formatProgress(makeSession({ goal: true, progress: { open: 9, done: 3, failed: 0 } }))).toBe("3/12");
  expect(formatProgress(makeSession({ goal: true, progress: null }))).toBeNull();
  expect(formatProgress(makeSession({ goal: false, progress: { open: 5, done: 5, failed: 1 } }))).toBeNull();
});

test("sortSessions orders sessions across machines by most recent activity first", () => {
  const m1: Machine = { id: "m1", name: "Mac", online: true };
  const m2: Machine = { id: "m2", name: "Linux", online: false };
  const sorted = sortSessions([
    { machine: m1, sessions: [makeSession({ id: "old", active: 10, created: 10 }), makeSession({ id: "tie-b", active: 50, created: 20 })] },
    { machine: m2, sessions: [makeSession({ id: "newest", active: 90, created: 30 }), makeSession({ id: "tie-a", active: 50, created: 25 })] },
  ]);
  expect(sorted.map((e) => `${e.machine.id}:${e.session.id}`)).toEqual(["m2:newest", "m2:tie-a", "m1:tie-b", "m1:old"]);
});

test("statusVariant maps online states and forces offline machines to offline", () => {
  expect(statusVariant("running", true)).toBe("online");
  expect(statusVariant("waiting", true)).toBe("idle");
  expect(statusVariant("stuck", true)).toBe("busy");
  expect(statusVariant("done", true)).toBe("offline");
  expect(statusVariant("running", false)).toBe("offline");
  expect(statusVariant("stuck", false)).toBe("offline");
});

test("selectionExists checks both main and worker threads", () => {
  const groups = [
    {
      machine: { id: "local", name: "Local", online: true },
      sessions: [
        makeSession({
          id: "s1",
          workers: [{ role: { name: "reviewer", agent: "codex" } }],
        }),
      ],
    },
  ];
  expect(selectionExists(groups, { machine: "local", session: "s1", thread: "main" })).toBe(true);
  expect(selectionExists(groups, { machine: "local", session: "s1", thread: "reviewer" })).toBe(true);
  expect(selectionExists(groups, { machine: "local", session: "s1", thread: "writer" })).toBe(false);
  expect(selectionExists(groups, { machine: "local", session: "missing", thread: "main" })).toBe(false);
  expect(isSelected({ machine: "local", session: "s1", thread: "main" }, "local", "s1", "main")).toBe(true);
  expect(isSelected(null, "local", "s1", "main")).toBe(false);
});

test("treeRows puts each session's Worker rows right after it, keyed by machine, session and role", () => {
  const m: Machine = { id: "m", name: "Mac", online: true };
  const rows = treeRows([
    {
      machine: m,
      sessions: [
        makeSession({ id: "old", active: 10 }),
        makeSession({ id: "new", active: 20, workers: [{ role: { name: "reviewer", agent: "codex" } }] }),
      ],
    },
  ]);
  expect(rows.map((r) => [r.key, r.worker])).toEqual([
    ["m:new", null],
    ["m:new:reviewer", "reviewer"],
    ["m:old", null],
  ]);
});
