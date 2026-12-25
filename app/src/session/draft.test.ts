import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Create } from "../protocol/Create";
import type { Session } from "../protocol/Session";
import { Failed } from "../net/core";
import { createComposerState } from "../composer/state";
import { newDraft, nextDraft } from "./draft";

const agent = (id: string, modes: string[] | null): AgentInfo => ({
  decl: { id, name: id, detect: id, command: [id] },
  builtin: true,
  found: { id, path: `/bin/${id}`, version: { Ok: "1" } },
  enabled: { on: true, models: [], manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
  ...(modes ? { caps: { resume: false, fork: false, image: false, resource: false, modes: modes.map((m) => ({ id: m, name: m })), auth: [] } } : {}),
});

test("create sends the mode the picker shows: Plan to a main agent with a plan mode, auto to one known without it, a Swarm judged by the chosen agent too", async () => {
  const machines = signal([{ machine: { id: "m", name: "m", online: true }, sessions: [] }]);
  const draft = newDraft(machines as never, () => true);
  const agents = [agent("planner", ["default", "plan"]), agent("plain", ["default"])];
  const workflows = [{ name: "w", roles: [{ name: "main", agent: "plain" }], prompt: "", default: true, builtin: false }];
  const sent: Create[] = [];
  const send = async (_: string, req: Create) => {
    sent.push(req);
    return { session: {} as Session, live: true };
  };
  const catalog = { machine: "m", agents, workflows };
  for (const [edit, want] of [
    [{ agent: "planner" }, "plan"],
    [{ agent: "plain" }, undefined],
    [{ agent: "planner", swarm: true, workflow: "w" }, "plan"],
    [{ agent: "plain", swarm: true, workflow: "w" }, undefined],
  ] as const) {
    draft.choose("m");
    draft.edit({ dir: "/r", permission: "plan", swarm: false, ...edit });
    await draft.create("go", [], catalog, send);
    expect(sent[sent.length - 1].permission).toBe(want);
  }
});

test("a create refused because the folder is busy marks the draft dirBusy until its next send or edit; other failures do not (T129)", async () => {
  const machines = signal([{ machine: { id: "m", name: "m", online: true }, sessions: [] }]);
  const draft = newDraft(machines as never, () => true);
  const catalog = { machine: "m", agents: [agent("plain", ["default"])], workflows: [] };
  let refuse: Failed | Error = new Failed({ kind: "dir_busy", message: "busy" });
  const send = async () => {
    throw refuse;
  };
  draft.choose("m");
  draft.edit({ dir: "/r", agent: "plain" });
  await draft.create("go", [], catalog, send).catch(() => {});
  expect(draft.current().dirBusy).toBe(true);
  expect(draft.current().error).not.toBeNull();
  draft.edit({ dir: "/s" });
  expect(draft.current().dirBusy).toBe(false);
  await draft.create("go", [], catalog, send).catch(() => {});
  expect(draft.current().dirBusy).toBe(true);
  refuse = new Failed({ kind: "io", message: "disk" });
  await draft.create("go", [], catalog, send).catch(() => {});
  expect(draft.current().dirBusy).toBe(false);
  expect(draft.current().error).not.toBeNull();
});

test("T207: the next draft takes over images and skills only on the machine their text stays on", async () => {
  for (const [name, start, place, text, chips] of [
    ["the folder key on another machine", "a", { machine: "b", dir: "/b" }, "on b", []],
    ["New, back to the default machine", "b", null, "", []],
    ["the folder key on the same machine", "a", { machine: "a", dir: "/x" }, "typed", ["shot.png", "tidy"]],
    ["New on the default machine", "a", null, "typed", ["shot.png", "tidy"]],
    ["images without a text, on another machine", "a:", { machine: "b", dir: "/b" }, "on b", []],
    ["images without a text, on the same machine", "a:", null, "", ["shot.png", "tidy"]],
    ["a text typed on another machine and cleared, then images on this one", "b-", null, "", ["shot.png", "tidy"]],
    ["a text typed before its draft moved to this machine", "a>b", { machine: "b", dir: "/b" }, "on b", []],
  ] as const) {
    const disk = new Map([["draft:b:new", "on b"]]);
    const store = { getItem: async (k: string) => disk.get(k) ?? null, setItem: async (k: string, v: string) => void disk.set(k, v), removeItem: async (k: string) => void disk.delete(k), keys: async () => [...disk.keys()] };
    const machines = signal(["a", "b"].map((id) => ({ machine: { id, name: id, online: true }, sessions: [] })));
    const draft = newDraft(machines as never, () => true);
    const state = createComposerState({ store, machine: () => draft.machine()?.id ?? null });
    await new Promise((r) => setTimeout(r, 5));
    const key = () => `new:${draft.current().rev}`;
    draft.seed(start[0], `/${start[0]}`);
    if (start !== "a:") state.setDraft(key(), "typed");
    if (start === "b-") (state.setDraft(key(), ""), draft.choose("a"));
    state.setChips(key(), [{ id: "i", name: "shot.png", attach: { kind: "image", mime: "image/png", name: "shot.png", data: "AAAA" } }, { id: "s", name: "tidy", attach: { kind: "skill", name: "tidy" } }]);
    if (start === "a>b") draft.choose("b");
    nextDraft(draft, state, place, true);
    state.restore(key());
    expect([name, state.draft(key()), state.chips(key()).map((c) => c.name)]).toEqual([name, text, chips]);
  }
});

test("T227: what is being read for the new session stays with it as it moves to another machine, and goes with its attachments to the draft that takes them over; a draft that is gone takes it along", async () => {
  const machines = signal(["a", "b"].map((id) => ({ machine: { id, name: id, online: true }, sessions: [] })));
  const draft = newDraft(machines as never, () => true);
  const state = createComposerState({ store: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, keys: async () => [] }, machine: () => draft.machine()?.id ?? null });
  const key = () => `new:${draft.current().rev}`;
  draft.seed("a", "/a");
  const pick = state.beginPick(key());
  draft.choose("b");
  expect([pick.live(), pick.key() === key(), state.picking(key())]).toEqual([true, true, true]);
  const was = key();
  nextDraft(draft, state, { machine: "b", dir: "/b" }, true);
  expect([key() !== was, pick.live(), pick.key() === key(), state.picking(key()), state.picking(was)]).toEqual([true, true, true, true, false]);
  nextDraft(draft, state, { machine: "a", dir: "/a" }, true);
  expect([pick.live(), state.picking(key())]).toEqual([false, false]);
  pick.end();
});
