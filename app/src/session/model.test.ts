import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import { backShareId, classifyCreateError, createErrorKey, createRequest, onlineMachines, pickMachine, titleShareId, usedDirectories } from "./model";

const mkSession = (id: string, dir: string, active: number): Session => ({
  id,
  dir,
  agent: "claude",
  title: id,
  status: "waiting",
  goal: false,
  created: active,
  active,
});

const MACHINES: MachineSessions[] = [
  { machine: { id: "m1", name: "Mac", online: false }, sessions: [mkSession("s1", "/work/a", 100)] },
  {
    machine: { id: "m2", name: "Win", online: true },
    sessions: [
      mkSession("s2", "/work/old", 10),
      mkSession("s3", "/work/new", 50),
      mkSession("s4", "/work/new", 20),
      mkSession("s6", "/work/new ", 40),
    ],
  },
  { machine: { id: "m3", name: "Linux", online: true }, sessions: [mkSession("s5", "/home/dev", 30)] },
];

test("onlineMachines and pickMachine skip offline machines and fall back to the first online machine", () => {
  expect(onlineMachines(MACHINES).map((m) => m.id)).toEqual(["m2", "m3"]);
  expect(pickMachine(MACHINES, null)?.id).toBe("m2");
  expect(pickMachine(MACHINES, "m3")?.id).toBe("m3");
  expect(pickMachine(MACHINES, "m1")?.id).toBe("m2");
  expect(pickMachine([MACHINES[0]], null)).toBeNull();
});

test("usedDirectories deduplicates exact per-machine directories without trimming valid trailing spaces", () => {
  expect(usedDirectories(MACHINES, "m2")).toEqual(["/work/new", "/work/new ", "/work/old"]);
  expect(usedDirectories(MACHINES, "m3")).toEqual(["/home/dev"]);
  expect(usedDirectories(MACHINES, null)).toEqual([]);
  expect(usedDirectories(MACHINES, "missing")).toEqual([]);
});

test("createErrorKey maps known create errors and falls back to generic failure copy", () => {
  expect(createErrorKey("not_dir")).toBe("new.error.not_dir");
  expect(createErrorKey("dir_busy")).toBe("new.error.dir_busy");
  expect(createErrorKey("agent_disabled")).toBe("new.error.agent_disabled");
  expect(createErrorKey("model_disabled")).toBe("new.error.model_disabled");
  expect(createErrorKey("unusable")).toBe("new.error.unusable");
  expect(createErrorKey("workflow_not_found")).toBe("new.error.workflow_not_found");
  expect(createErrorKey("io")).toBe("new.error.failed");
  expect(createErrorKey(null)).toBe("new.error.failed");

  expect(classifyCreateError("not_dir", "missing")).toEqual({ field: "dir", key: "new.error.not_dir" });
  expect(classifyCreateError("dir_busy", "busy")).toEqual({ field: "dir", key: "new.error.dir_busy" });
  expect(classifyCreateError("needs_login", "  Authentication required  ")).toEqual({ field: "form", raw: "Authentication required" });
  expect(classifyCreateError("needs_login", "   ")).toEqual({ field: "form", key: "new.error.failed" });
  expect(classifyCreateError("workflow_not_found", "missing")).toEqual({ field: "form", key: "new.error.workflow_not_found" });
});

test("createRequest builds single-agent or Swarm payloads and preserves both directory and message whitespace", () => {
  const code = "  fn main() {}\n";
  expect(createRequest({ dir: "/repo/trailing ", text: code, goal: true, swarm: false, agent: "claude", model: "opus", workflow: "ely" })).toEqual({
    dir: "/repo/trailing ",
    agent: "claude",
    model: "opus",
    text: code,
    goal: true,
  });
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: true, agent: "claude", model: "opus", workflow: "ely" })).toEqual({
    dir: "/repo",
    workflow: "ely",
    text: code,
    goal: false,
  });
  expect(createRequest({ dir: "   ", text: code, goal: false, swarm: false, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: "   ", goal: false, swarm: false, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: true, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: false, agent: null, model: null, workflow: "ely" })).toBeNull();
});

test("titleShareId and backShareId produce distinct deterministic shared-bounds keys", () => {
  expect(titleShareId("m1", "s1", "main")).toBe("title:m1:s1:main");
  expect(titleShareId("m1", "s1", "reviewer")).toBe("title:m1:s1:reviewer");
  expect(backShareId("m1", "s1")).toBe("title-back:m1:s1");
});
