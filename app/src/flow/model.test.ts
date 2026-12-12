import { expect, test } from "nsh/test";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { blocks, contentText, duration, stuckReason } from "./model";

let seq = 0;
const ev = (event: Record<string, unknown>) => ({ seq: ++seq, at: 0, ...event }) as ThreadEvent;

test("text chunks of one reply join; a status, tool call or user message ends the reply", () => {
  seq = 0;
  const out = blocks([
    ev({ type: "user", text: "hi" }),
    ev({ type: "text", text: "a" }),
    ev({ type: "text", text: "b" }),
    ev({ type: "status", status: "waiting" }),
    ev({ type: "text", text: "c" }),
    ev({ type: "tool", id: "t", title: "x" }),
    ev({ type: "text", text: "d" }),
  ]);
  expect(out.map((b) => [b.type, b.key, "text" in b ? b.text : ""])).toEqual([
    ["user", "user:1", "hi"],
    ["text", "text:2", "ab"],
    ["text", "text:5", "c"],
    ["tool", "tool:t", ""],
    ["text", "text:7", "d"],
  ]);
});

test("tool updates merge into the call where it started, leaving out fields they do not send", () => {
  seq = 0;
  const out = blocks([
    ev({ type: "tool", id: "t", title: "Read a", kind: "read", status: "in_progress", input: { path: "a" } }),
    ev({ type: "consult", role: "reviewer", ms: 1200 }),
    ev({ type: "tool", id: "t", title: null, status: "completed", output: "body" }),
  ]);
  expect(out.length).toBe(2);
  expect(out[0]).toEqual({ type: "tool", key: "tool:t", tool: { id: "t", title: "Read a", kind: "read", status: "completed", input: { path: "a" }, output: "body" } });
  expect(out[1]).toEqual({ type: "consult", key: "consult:2", role: "reviewer", ms: 1200 });
});

test("the stuck reason is the last error: its own copy for known kinds, the raw message otherwise", () => {
  seq = 0;
  expect(stuckReason([ev({ type: "error", message: "x", kind: "store" }), ev({ type: "error", message: "late", kind: "no_progress" })])).toEqual({ key: "flow.stuck.no_progress", detail: null });
  expect(stuckReason([ev({ type: "error", message: "Authentication required", kind: "needs_login" })])).toEqual({
    key: "flow.stuck.needs_login",
    detail: "Authentication required",
  });
  expect(stuckReason([ev({ type: "error", message: "boom" })])).toEqual({ key: "flow.stuck.failed", detail: "boom" });
  expect(stuckReason([ev({ type: "user", text: "hi" })])).toBeNull();
});

test("durations under a minute are seconds, longer ones minutes and seconds", () => {
  expect(duration(400)).toEqual({ key: "time.seconds", values: { s: 0 } });
  expect(duration(59_400)).toEqual({ key: "time.seconds", values: { s: 59 } });
  expect(duration(75_000)).toEqual({ key: "time.minutes", values: { m: 1, s: 15 } });
});

test("tool content blocks show their text, a diff its path, removed and added lines", () => {
  expect(contentText([{ type: "content", content: { type: "text", text: "out" } }, { type: "diff", path: "a.rs", newText: "fn a() {}" }])).toBe("out\na.rs\n+ fn a() {}");
  expect(contentText([{ type: "diff", path: "settings.txt", oldText: "port=8080", newText: "" }])).toBe("settings.txt\n- port=8080");
  expect(contentText([{ type: "diff", path: "b.rs", oldText: "x\ny", newText: "z" }])).toBe("b.rs\n- x\n- y\n+ z");
});
