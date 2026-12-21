import { expect, test } from "nsh/test";
import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import { ago, fallbackSelection, folderKey, formatProgress, isSelected, readUpTo, rowState, SECTION_KEY, selectionExists, shortNamed, sidebarRows, statusVariant, rowFit, treeLine, unread } from "./model";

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
    rev: 1,
    ...overrides,
  };
}

const mac: Machine = { id: "mac", name: "Mac", online: true };
const box: Machine = { id: "box", name: "Box", online: false };
const none = new Set<string>();

test("shortNamed shows a host name up to its first dot, an IP address whole, and full names where short ones meet (A105)", () => {
  const names = (list: string[]) => shortNamed(list.map((name, i) => ({ id: `${i}`, name, online: true }))).map((m) => m.name);
  expect(names(["leidianyayideMacBook-Air.local", "RaidenMei", "192.168.1.20", "fd7a::1", ".x", "1.2.3.4.5", "300.1.1.1"])).toEqual(["leidianyayideMacBook-Air", "RaidenMei", "192.168.1.20", "fd7a::1", ".x", "1", "300"]);
  expect(names(["mini.local", "mini.lan", "box.lan"])).toEqual(["mini.local", "mini.lan", "box"]);
});

test("formatProgress formats Goal counts only when Goal is enabled and progress exists", () => {
  expect(formatProgress(makeSession({ goal: true, progress: { open: 26, done: 12, failed: 2 } }))).toBe("12/40 · 2 [!]");
  expect(formatProgress(makeSession({ goal: true, progress: { open: 9, done: 3, failed: 0 } }))).toBe("3/12");
  expect(formatProgress(makeSession({ goal: true, progress: null }))).toBeNull();
  expect(formatProgress(makeSession({ goal: false, progress: { open: 5, done: 5, failed: 1 } }))).toBeNull();
});

test("sidebarRows groups a machine's sessions by folder, newest folder and session first, and names same-named folders by their parent", () => {
  const { rows, target } = sidebarRows(
    [
      {
        machine: mac,
        sessions: [
          makeSession({ id: "a1", dir: "/a/app", active: 10 }),
          makeSession({ id: "lib", dir: "/c/lib", active: 50 }),
          makeSession({ id: "b1", dir: "/b/app", active: 30 }),
          makeSession({ id: "a2", dir: "/a/app", active: 40, created: 5 }),
          makeSession({ id: "a3", dir: "/a/app", active: 40, created: 9 }),
        ],
      },
    ],
    null,
    none,
  );
  expect(rows.map((r) => r.key)).toEqual([
    folderKey("mac", "/c/lib"),
    "session:mac:lib",
    folderKey("mac", "/a/app"),
    "session:mac:a3",
    "session:mac:a2",
    "session:mac:a1",
    folderKey("mac", "/b/app"),
    "session:mac:b1",
  ]);
  expect(rows.filter((r) => r.kind === "folder").map((r) => (r.kind === "folder" ? r.label : ""))).toEqual(["lib", "a/app", "b/app"]);
  expect(target).toBeNull();
});

test("sidebarRows lists Workers under the selected session only and lights the selected thread's row", () => {
  const swarm = makeSession({ id: "sw", active: 20, workers: [{ role: { name: "advisor", agent: "claude" } }, { role: { name: "reviewer", agent: "codex" } }] });
  const other = makeSession({ id: "ot", active: 10, workers: [{ role: { name: "writer", agent: "agy" } }] });
  const groups = [{ machine: mac, sessions: [swarm, other] }];

  const plain = sidebarRows(groups, null, none);
  expect(plain.rows.some((r) => r.kind === "worker")).toBe(false);

  const main = sidebarRows(groups, { machine: "mac", session: "sw", thread: "main" }, none);
  expect(main.rows.map((r) => r.key)).toEqual([folderKey("mac", "/repo"), "session:mac:sw", "worker:mac:sw:advisor", "worker:mac:sw:reviewer", "session:mac:ot"]);
  expect(main.target).toBe("session:mac:sw");

  const worker = sidebarRows(groups, { machine: "mac", session: "sw", thread: "reviewer" }, none);
  expect(worker.target).toBe("worker:mac:sw:reviewer");
});

test("a collapsed folder hides its sessions and their Workers, and the highlight of a selection inside it lands on the folder", () => {
  const groups = [
    {
      machine: mac,
      sessions: [
        makeSession({ id: "in", dir: "/work", active: 30, workers: [{ role: { name: "reviewer", agent: "codex" } }] }),
        makeSession({ id: "out", dir: "/play", active: 20 }),
      ],
    },
  ];
  const shut = new Set([folderKey("mac", "/work")]);
  const main = sidebarRows(groups, { machine: "mac", session: "in", thread: "main" }, shut);
  expect(main.rows.map((r) => r.key)).toEqual([folderKey("mac", "/work"), folderKey("mac", "/play"), "session:mac:out"]);
  expect(main.rows[0].kind === "folder" && main.rows[0].open).toBe(false);
  expect(main.target).toBe(folderKey("mac", "/work"));
  expect(sidebarRows(groups, { machine: "mac", session: "in", thread: "reviewer" }, shut).target).toBe(folderKey("mac", "/work"));
  expect(sidebarRows(groups, { machine: "mac", session: "out", thread: "main" }, shut).target).toBe("session:mac:out");
});

test("no two rows share a key, so a session named like another machine still gets the highlight", () => {
  const hex = "0123456789abcdef0123456789abcdef";
  const groups = [
    { machine: { id: hex, name: "Hex", online: true }, sessions: [] },
    { machine: { id: "machine", name: "Plain", online: true }, sessions: [makeSession({ id: hex })] },
  ];
  const { rows, target } = sidebarRows(groups, { machine: "machine", session: hex, thread: "main" }, none);
  expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  expect(rows.find((r) => r.key === target)?.kind).toBe("session");
});

test("a query keeps the sessions whose title holds it in any case, with their folders and machines, and folder names stay as without it", () => {
  const groups = [
    {
      machine: mac,
      sessions: [
        makeSession({ id: "auth", dir: "/a/app", title: "Fix AUTH retries", active: 30 }),
        makeSession({ id: "docs", dir: "/b/app", title: "Write docs", active: 20 }),
        makeSession({ id: "ui", dir: "/a/app", title: "Polish UI", active: 10 }),
      ],
    },
    { machine: box, sessions: [makeSession({ id: "far", dir: "/x", title: "Auth on the box", active: 5 })] },
    { machine: { id: "none", name: "None", online: true }, sessions: [makeSession({ id: "z", title: "Zebra" })] },
  ];
  const found = sidebarRows(groups, { machine: "mac", session: "auth", thread: "main" }, none, "aUtH");
  expect(found.rows.map((r) => [r.key, r.pad, r.y])).toEqual([
    ["machine:mac", 0, 0],
    [folderKey("mac", "/a/app"), 0, 28],
    ["session:mac:auth", 0, 56],
    ["machine:box", 16, 100],
    [folderKey("box", "/x"), 0, 128],
    ["session:box:far", 0, 156],
  ]);
  expect(found.rows[1].kind === "folder" && found.rows[1].label).toBe("a/app");
  expect(found.target).toBe("session:mac:auth");
  expect(sidebarRows(groups, { machine: "mac", session: "docs", thread: "main" }, none, "auth").target).toBeNull();
  expect(sidebarRows(groups, null, none, "nothing").rows).toEqual([]);
});

test("the title search folds case a code point at a time: a final sigma matches σ and Σ, also inside a word, and ß, ẞ and ss match each other", () => {
  const groups = [
    {
      machine: mac,
      sessions: [
        makeSession({ id: "greek", title: "ΟΣ", active: 4 }),
        makeSession({ id: "word", title: "ΣΟΦΟΣΑ", active: 3 }),
        makeSession({ id: "street", title: "Straße", active: 2 }),
        makeSession({ id: "upper", title: "STRAẞE", active: 1 }),
      ],
    },
  ];
  const found = (query: string) => sidebarRows(groups, null, none, query).rows.filter((r) => r.kind === "session").map((r) => r.key);
  expect(found("ος")).toEqual(["session:mac:greek", "session:mac:word"]);
  expect(found("ΟΣ")).toEqual(["session:mac:greek", "session:mac:word"]);
  expect(found("ΣΟΦΟΣ")).toEqual(["session:mac:word"]);
  expect(found("σοφος")).toEqual(["session:mac:word"]);
  const streets = ["session:mac:street", "session:mac:upper"];
  expect(found("STRAẞE")).toEqual(streets);
  expect(found("straße")).toEqual(streets);
  expect(found("STRASSE")).toEqual(streets);
  expect(found("ẞ")).toEqual(streets);
  expect(found("ß")).toEqual(streets);
});

test("rows stack at 28 with 8 above a later folder; more than one machine adds a header per machine, in directory order, 16 above the later ones", () => {
  const one = sidebarRows(
    [{ machine: mac, sessions: [makeSession({ id: "x", dir: "/x", active: 20 }), makeSession({ id: "y", dir: "/y", active: 10 })] }],
    null,
    none,
  );
  expect(one.rows.map((r) => [r.key, r.pad, r.y])).toEqual([
    [folderKey("mac", "/x"), 0, 0],
    ["session:mac:x", 0, 28],
    [folderKey("mac", "/y"), 8, 64],
    ["session:mac:y", 0, 92],
  ]);

  const two = sidebarRows(
    [
      { machine: mac, sessions: [makeSession({ id: "old", dir: "/m", active: 1 })] },
      { machine: box, sessions: [makeSession({ id: "new", dir: "/b", active: 99 })] },
      { machine: { id: "empty", name: "Empty", online: true }, sessions: [] },
    ],
    null,
    none,
  );
  expect(two.rows.map((r) => [r.key, r.pad, r.y])).toEqual([
    ["machine:mac", 0, 0],
    [folderKey("mac", "/m"), 0, 28],
    ["session:mac:old", 0, 56],
    ["machine:box", 16, 100],
    [folderKey("box", "/b"), 0, 128],
    ["session:box:new", 0, 156],
    ["machine:empty", 16, 200],
  ]);
});

test("ago steps through now, minutes, hours, days and weeks", () => {
  const MIN = 60_000;
  const at = 1_000_000_000_000;
  const step = (gone: number) => ago(at - gone, at);
  expect(step(0)).toEqual({ key: "time.ago.now", n: 0 });
  expect(step(-5 * MIN)).toEqual({ key: "time.ago.now", n: 0 });
  expect(step(MIN - 1)).toEqual({ key: "time.ago.now", n: 0 });
  expect(step(MIN)).toEqual({ key: "time.ago.minutes", n: 1 });
  expect(step(60 * MIN - 1)).toEqual({ key: "time.ago.minutes", n: 59 });
  expect(step(60 * MIN)).toEqual({ key: "time.ago.hours", n: 1 });
  expect(step(24 * 60 * MIN - 1)).toEqual({ key: "time.ago.hours", n: 23 });
  expect(step(24 * 60 * MIN)).toEqual({ key: "time.ago.days", n: 1 });
  expect(step(7 * 24 * 60 * MIN - 1)).toEqual({ key: "time.ago.days", n: 6 });
  expect(step(7 * 24 * 60 * MIN)).toEqual({ key: "time.ago.weeks", n: 1 });
  expect(step(30 * 24 * 60 * MIN)).toEqual({ key: "time.ago.weeks", n: 4 });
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

test("fallbackSelection falls back from a removed Worker thread to its live main thread, and returns null when the session is gone", () => {
  const groups = [{ machine: mac, sessions: [makeSession({ id: "s1", workers: [{ role: { name: "reviewer", agent: "codex" } }] })] }];
  expect(fallbackSelection(groups, { machine: "mac", session: "s1", thread: "reviewer" })).toEqual({ machine: "mac", session: "s1", thread: "reviewer" });
  expect(fallbackSelection(groups, { machine: "mac", session: "s1", thread: "writer" })).toEqual({ machine: "mac", session: "s1", thread: "main" });
  expect(fallbackSelection(groups, { machine: "mac", session: "gone", thread: "writer" })).toBeNull();
});

test("rowState ranks approval, input, running, failed, plan, done; unread compares the last turn end with what was read", () => {
  expect(rowState(makeSession({ permits: ["p"], attention: "input", status: "running" }))).toBe("approval");
  expect(rowState(makeSession({ attention: "input", status: "running" }))).toBe("input");
  expect(rowState(makeSession({ status: "running" }))).toBe("running");
  expect(rowState(makeSession({ status: "stuck" }))).toBe("failed");
  expect(rowState(makeSession({ attention: "failed" }))).toBe("failed");
  expect(rowState(makeSession({ attention: "plan" }))).toBe("plan");
  expect(rowState(makeSession({ attention: "done" }))).toBe("done");
  expect(rowState(makeSession())).toBeNull();
  expect([unread(makeSession({ ended: 9, seen: 5 })), unread(makeSession({ ended: 5, seen: 5 })), unread(makeSession())]).toEqual([true, false, false]);
});

test("sidebarRows puts sessions that need the user on top, pinned ones first in their folder, archived ones in a collapsible section at the bottom", () => {
  const sessions = [
    makeSession({ id: "old", dir: "/a", active: 10 }),
    makeSession({ id: "pin", dir: "/a", active: 5, pinned: true }),
    makeSession({ id: "ask", dir: "/a", active: 20, permits: ["p1"] }),
    makeSession({ id: "plan", dir: "/b", active: 30, attention: "plan", title: "Plan review" }),
    makeSession({ id: "run", dir: "/b", active: 40, status: "running" }),
    makeSession({ id: "gone", dir: "/a", active: 50, archived: true, attention: "failed" }),
  ];
  const keys = (r: { rows: { key: string }[] }) => r.rows.map((x) => x.key);
  const open = sidebarRows([{ machine: mac, sessions }], { machine: "mac", session: "gone", thread: "main" }, none);
  expect(keys(open)).toEqual([
    SECTION_KEY.inbox,
    "session:mac:plan",
    "session:mac:ask",
    folderKey("mac", "/b"),
    "session:mac:run",
    folderKey("mac", "/a"),
    "session:mac:pin",
    "session:mac:old",
    SECTION_KEY.archived,
    "session:mac:gone",
  ]);
  expect(open.target).toBe("session:mac:gone");
  const shut = sidebarRows([{ machine: mac, sessions }], { machine: "mac", session: "gone", thread: "main" }, new Set([SECTION_KEY.archived]));
  expect(keys(shut).slice(-1)).toEqual([SECTION_KEY.archived]);
  expect(shut.target).toBe(SECTION_KEY.archived);
  expect(keys(sidebarRows([{ machine: mac, sessions }], null, none, "review"))).toEqual([SECTION_KEY.inbox, "session:mac:plan"]);
});

test("readUpTo marks a turn end read only while the pushed main thread is on screen with Core online and holds that end", () => {
  const ended = makeSession({ ended: 9, seen: 4 });
  const on = { session: ended, thread: "main", pushedMain: true, shown: true, online: true, last: 9 };
  expect(readUpTo(on)).toBe(9);
  // A phone in the background, a hidden window, a Worker pushed, Core offline or the end not yet read in: nothing.
  expect(readUpTo({ ...on, shown: false })).toBeNull();
  expect(readUpTo({ ...on, pushedMain: false })).toBeNull();
  // T134 T86① (V82): a phone on a Worker page while the main thread's reads still end has the main thread pushed but not on screen.
  expect(readUpTo({ ...on, thread: "reviewer" })).toBeNull();
  expect(readUpTo({ ...on, online: false })).toBeNull();
  expect(readUpTo({ ...on, last: 8 })).toBeNull();
  // Back in front, or online again after a reconnect, the same end is asked for again; once Core pushes seen, never.
  expect(readUpTo({ ...on, shown: true, online: true })).toBe(9);
  expect(readUpTo({ ...on, session: makeSession({ ended: 9, seen: 9 }) })).toBeNull();
});

test("runs of automations stay out of folder groups but still need you and archive as before (T129)", () => {
  const sessions = [
    makeSession({ id: "plain", dir: "/w" }),
    makeSession({ id: "run", dir: "/w", automation: "a1" }),
    makeSession({ id: "only", dir: "/runs", automation: "a1" }),
    makeSession({ id: "asks", dir: "/w", automation: "a1", status: "stuck" }),
    makeSession({ id: "old", dir: "/w", automation: "a1", archived: true }),
  ];
  const isRun = (_m: string, s: Session) => s.automation === "a1";
  const keys = sidebarRows([{ machine: mac, sessions }], null, none, "", 32, isRun).rows.map((r) => r.key);
  expect(keys).toEqual([SECTION_KEY.inbox, "session:mac:asks", folderKey("mac", "/w"), "session:mac:plain", SECTION_KEY.archived, "session:mac:old"]);
  expect(sidebarRows([{ machine: mac, sessions }], null, none).rows.map((r) => r.key)).toContain("session:mac:run");
});

test("T135a tree line: the tree line runs beside the sessions and Workers of the folder holding the selected thread and ends at the last; none for a collapsed folder or Needs attention", () => {
  const sessions = [
    makeSession({ id: "a1", dir: "/a", active: 30, workers: [{ role: { name: "rev" } }] as Session["workers"] }),
    makeSession({ id: "a2", dir: "/a", active: 20 }),
    makeSession({ id: "b1", dir: "/b", active: 10 }),
    makeSession({ id: "ask", dir: "/a", active: 40, attention: "input" }),
  ];
  const line = (sel: { session: string; thread: string } | null, collapsed = none) => {
    const { rows, target } = sidebarRows([{ machine: mac, sessions }], sel && { machine: "mac", ...sel }, collapsed);
    return [...treeLine(rows, target)];
  };
  expect(line({ session: "a2", thread: "main" })).toEqual([["session:mac:a1", false], ["session:mac:a2", true]]);
  expect(line({ session: "a1", thread: "rev" })).toEqual([["session:mac:a1", false], ["worker:mac:a1:rev", false], ["session:mac:a2", true]]);
  expect(line({ session: "b1", thread: "main" })).toEqual([["session:mac:b1", true]]);
  expect(line({ session: "a2", thread: "main" }, new Set([folderKey("mac", "/a")]))).toEqual([]);
  expect(line(null)).toEqual([]);
  expect(line({ session: "ask", thread: "main" })).toEqual([]);
});

test("T135a row marks: the PR number gives way first, then the pin; an unmeasured row shows all", () => {
  const marks = { pr: "PR #123456", pinned: true, trail: "120/400 · 12 [!]" };
  expect(rowFit(0, marks)).toEqual({ pr: true, pinned: true });
  expect(rowFit(400, marks)).toEqual({ pr: true, pinned: true });
  expect(rowFit(320, marks)).toEqual({ pr: false, pinned: true });
  expect(rowFit(200, marks)).toEqual({ pr: false, pinned: false });
  expect(rowFit(200, { ...marks, pr: null, pinned: false })).toEqual({ pr: false, pinned: false });
});
