import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import { needsYou, rowState, SECTION_KEY, sidebarRows, unread } from "./model";

const ORDER = ["approval", "input", "running", "failed", "plan", "done"];

// A row's state reads the status, the attention and whether any request waits; how many wait is not read, so none, one and two stand for all. The archive mark is the sections' alone.
test("I64 exhaustive: over every status, attention, request and archive mark, a row shows the first state that holds, and its session sits in the one section that state and mark name", () => {
  let cases = 0;
  for (const status of ["running", "waiting", "stuck", "done"] as const)
    for (const attention of [undefined, null, "input", "failed", "plan", "done"] as const)
      for (const permits of [undefined, [], ["p"], ["p", "q"]])
        for (const archived of [undefined, false, true]) {
          cases++;
          const s = { id: "s", dir: "/d", agent: "a", title: "t", goal: false, rev: 1, created: 0, active: 0, status, attention, permits, archived } as unknown as Session;
          const holds = [Boolean(permits?.length), attention === "input", status === "running", attention === "failed" || status === "stuck", attention === "plan", attention === "done" || status === "done"];
          const first = holds.indexOf(true);
          const at = JSON.stringify({ status, attention, permits, archived });
          expect([at, rowState(s)]).toEqual([at, first < 0 ? null : ORDER[first]]);
          const needs = !archived && [0, 1, 3, 4].includes(first);
          expect([at, needsYou(s)]).toEqual([at, needs]);
          const kinds = sidebarRows([{ machine: { id: "m", name: "M", online: true }, sessions: [s] }], null, new Set()).rows.map((r) => (r.kind === "section" ? r.key : r.kind));
          expect([at, kinds]).toEqual([at, [archived ? SECTION_KEY.archived : needs ? SECTION_KEY.inbox : first === 2 ? SECTION_KEY.running : "folder", "session"]]);
        }
  expect(cases).toBe(4 * (4 + 2) * 4 * 3);
  for (const ended of [undefined, 0, 1, 2]) for (const seen of [undefined, 0, 1, 2]) expect(unread({ ended, seen } as Session)).toBe((ended ?? 0) > (seen ?? 0));
});
