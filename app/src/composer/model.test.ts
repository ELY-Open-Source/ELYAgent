import { expect, test } from "nsh/test";
import { spotOf } from "./Picker";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Workflow } from "../protocol/Workflow";
import { agentChoices, cachedLevelsFor, canSend, defaultWorkflow, formatAgentChoice, modelName, modelSpoken, pickAgent, pickLevel, pickWorkflow, spokenAgentChoice, workflowChoices } from "./model";

const mkAgent = (id: string, name: string, opts: { found?: boolean; on?: boolean; fit?: AgentInfo["fit"]; models?: string[] } = {}): AgentInfo => ({
  decl: { id, name, detect: id, command: [id] },
  builtin: true,
  found: opts.found === false ? null : { id, path: `/bin/${id}`, version: { Ok: "1.0" } },
  enabled: { on: opts.on ?? true, models: opts.models ?? [], manual: [] },
  checks: null,
  fit: opts.fit ?? "worker",
  checking: false, login: false,
});

const mkWorkflow = (name: string, isDefault = false): Workflow => ({
  name,
  roles: [],
  prompt: "",
  default: isDefault,
  builtin: name === "ely",
});

test("agentChoices keeps only installed, enabled, usable agents and their enabled models", () => {
  const agents = [
    mkAgent("claude", "Claude Code", { models: ["opus", "sonnet"] }),
    mkAgent("codex", "Codex", { on: false, models: ["gpt"] }),
    mkAgent("missing", "Missing", { found: false, models: ["m1"] }),
    mkAgent("broken", "Broken", { fit: "unusable", models: ["m2"] }),
    mkAgent("opencode", "OpenCode", { models: [] }),
  ];
  const choices = agentChoices(agents);
  expect(choices.map((c) => ({ agent: c.agent, model: c.model, group: c.group, display: c.display }))).toEqual([
    { agent: "claude", model: "opus", group: "Claude Code", display: "Claude Code · opus" },
    { agent: "claude", model: "sonnet", group: "Claude Code", display: "Claude Code · sonnet" },
    { agent: "opencode", model: null, group: null, display: "OpenCode" },
  ]);
});

test("a model shows the agent's name for it, its id while the catalog lacks it or another model has that name, and is read out with its id (A103)", () => {
  const catalog = { models: [{ id: "opus", name: "Opus 5.5" }, { id: "a", name: "Twin" }, { id: "b", name: "Twin" }, { id: "blank", name: "   " }], current: null, levels: [] };
  expect(["opus", "a", "b", "blank", "gone"].map((id) => modelName(catalog, id))).toEqual(["Opus 5.5", "a", "b", "blank", "gone"]);
  expect([modelName(null, "opus"), modelSpoken(catalog, "opus"), modelSpoken(catalog, "a")]).toEqual(["opus", "Opus 5.5, opus", "a"]);
  const claude = { ...mkAgent("claude", "Claude Code", { models: ["opus"] }), catalog };
  expect(agentChoices([claude]).map((c) => [c.model, c.label, c.spoken, c.display])).toEqual([["opus", "Opus 5.5", "Opus 5.5, opus", "Claude Code · Opus 5.5"]]);
  expect(formatAgentChoice("claude", "opus", [claude])).toBe("Claude Code · Opus 5.5");
  const off = { ...claude, enabled: { ...claude.enabled, models: [] } };
  expect([spokenAgentChoice("claude", "opus", [off]), spokenAgentChoice("claude", null, [off]), spokenAgentChoice("gone", "x", [])]).toEqual(["Claude Code, Opus 5.5, opus", "Claude Code", "gone, x"]);
});

test("formatAgentChoice uses agent display name when known and falls back to id", () => {
  const agents = [mkAgent("claude", "Claude Code")];
  expect(formatAgentChoice("claude", "opus", agents)).toBe("Claude Code · opus");
  expect(formatAgentChoice("claude", null, agents)).toBe("Claude Code");
  expect(formatAgentChoice("custom", "v2", agents)).toBe("custom · v2");
  expect(formatAgentChoice("custom", undefined, agents)).toBe("custom");
});

test("defaultWorkflow and pickWorkflow prefer the default workflow and fall back cleanly", () => {
  const workflows = [mkWorkflow("custom"), mkWorkflow("ely", true)];
  expect(defaultWorkflow(workflows)).toBe("ely");
  expect(pickWorkflow(workflows, null)).toBe("ely");
  expect(pickWorkflow(workflows, "custom")).toBe("custom");
  expect(pickWorkflow(workflows, "deleted")).toBe("ely");
  expect(workflowChoices(workflows).map((w) => w.value)).toEqual(["custom", "ely"]);
  expect(defaultWorkflow([])).toBeNull();
});

test("pickAgent keeps exact match, falls back to same agent, then first enabled choice", () => {
  const choices = agentChoices([
    mkAgent("claude", "Claude Code", { models: ["opus", "sonnet"] }),
    mkAgent("opencode", "OpenCode"),
  ]);
  expect(pickAgent(choices, "claude", "sonnet")?.display).toBe("Claude Code · sonnet");
  expect(pickAgent(choices, "claude", "removed")?.display).toBe("Claude Code · opus");
  expect(pickAgent(choices, "gone", null)?.display).toBe("Claude Code · opus");
  expect(pickAgent([], "claude", null)).toBeNull();
});

test("canSend enforces online, non-blank text, in-flight guard, ready flag, and draft target selection", () => {
  const base = { text: "hello", online: true, sending: false, locked: false, swarm: false, agent: "claude", workflow: null };
  expect(canSend(base)).toBe(true);
  expect(canSend({ ...base, ready: false })).toBe(false);
  expect(canSend({ ...base, text: "   \n  " })).toBe(false);
  expect(canSend({ ...base, online: false })).toBe(false);
  expect(canSend({ ...base, sending: true })).toBe(false);
  expect(canSend({ ...base, agent: null })).toBe(false);
  expect(canSend({ ...base, swarm: true, workflow: null })).toBe(false);
  expect(canSend({ ...base, swarm: true, workflow: "ely" })).toBe(true);
  expect(canSend({ ...base, locked: true, agent: null, workflow: null })).toBe(true);
});

test("cachedLevelsFor returns levels only when cached catalog applies to the active model, and pickLevel drops stale values", () => {
  const levels = [
    { id: "low", name: "Low" },
    { id: "high", name: "High" },
  ];
  const opusCat = { models: [{ id: "opus", name: "Opus" }], current: "opus", levels };
  const modelLessCat = { models: [], current: null, levels };
  expect(cachedLevelsFor(null, "opus")).toEqual([]);
  expect(cachedLevelsFor({ models: [], current: "opus", levels: [] }, "opus")).toEqual([]);
  expect(cachedLevelsFor(opusCat, "opus")).toEqual(levels);
  expect(cachedLevelsFor(opusCat, null)).toEqual(levels);
  expect(cachedLevelsFor(opusCat, "sonnet")).toEqual([]);
  expect(cachedLevelsFor(modelLessCat, "custom")).toEqual(levels);

  expect(pickLevel(levels, "high")).toBe("high");
  expect(pickLevel(levels, "max")).toBeNull();
  expect(pickLevel(levels, null)).toBeNull();
  expect(pickLevel([], "high")).toBeNull();
});

test("spotOf runs onReady in the same microtask without cross-session race, isolates reposition(), and cancels on dispose()", async () => {
  type MeasureResult = { pagePosition: { x: number; y: number }; bounds: { origin: { x: number; y: number }; size: { width: number; height: number } } };
  const bounds = (x: number, width: number): MeasureResult => ({
    pagePosition: { x, y: 0 },
    bounds: { origin: { x: 0, y: 0 }, size: { width, height: 32 } },
  });

  // 1. Exact microtask race: resolving measure() immediately followed on the same stack by Promise.resolve().then(switch to B + cancel) must NEVER open on B.
  let resolveA!: (val: MeasureResult) => void;
  const pA = new Promise<MeasureResult>((r) => {
    resolveA = r;
  });
  const gate1 = spotOf(() => ({ measure: () => pA as never }));
  let current = "A";
  let openedOn: string | null = null;
  const loc = gate1.locate(() => {
    openedOn = current;
  });
  resolveA(bounds(120, 88));
  const switched = Promise.resolve().then(() => {
    current = "B";
    gate1.cancel();
    openedOn = null;
  });
  await Promise.all([loc, switched]);
  expect(openedOn).toBeNull();

  // 2. Synchronous cancel before measure() resolves prevents onReady and leaves spot untouched.
  let resolve2!: (val: MeasureResult) => void;
  const p2 = new Promise<MeasureResult>((r) => {
    resolve2 = r;
  });
  const gate2 = spotOf(() => ({ measure: () => p2 as never }));
  let fired2 = false;
  const loc2 = gate2.locate(() => {
    fired2 = true;
  });
  gate2.cancel();
  resolve2(bounds(50, 70));
  await loc2;
  expect(fired2).toBe(false);
  expect(gate2.spot()).toEqual({ x: 0, width: 0 });

  // 3. Concurrent reposition() does NOT cancel an in-flight locate(onReady).
  let resolveOpen!: (val: MeasureResult) => void;
  let resolveReposition!: (val: MeasureResult) => void;
  let call = 0;
  const gate3 = spotOf(() => ({
    measure: () =>
      (++call === 1
        ? new Promise<MeasureResult>((r) => {
            resolveOpen = r;
          })
        : new Promise<MeasureResult>((r) => {
            resolveReposition = r;
          })) as never,
  }));
  let fired3 = false;
  const loc3 = gate3.locate(() => {
    fired3 = true;
  });
  const rep3 = gate3.reposition();
  resolveReposition(bounds(20, 40));
  await rep3;
  resolveOpen(bounds(30, 60));
  await loc3;
  expect(fired3).toBe(true);
  expect(gate3.spot()).toEqual({ x: 30, width: 60 });

  // 4. dispose() cancels both in-flight locate and reposition after unmount.
  let resolve4!: (val: MeasureResult) => void;
  const p4 = new Promise<MeasureResult>((r) => {
    resolve4 = r;
  });
  const gate4 = spotOf(() => ({ measure: () => p4 as never }));
  let fired4 = false;
  const loc4 = gate4.locate(() => {
    fired4 = true;
  });
  const rep4 = gate4.reposition();
  gate4.dispose();
  resolve4(bounds(99, 99));
  await Promise.all([loc4, rep4]);
  expect(fired4).toBe(false);
  expect(gate4.spot()).toEqual({ x: 0, width: 0 });

  // 5. A stale reposition() started before cancel() cannot overwrite a later session's locate() spot.
  let resolveRepA!: (val: MeasureResult) => void;
  let resolveLocB!: (val: MeasureResult) => void;
  let call5 = 0;
  const gate5 = spotOf(() => ({
    measure: () =>
      (++call5 === 1
        ? new Promise<MeasureResult>((r) => {
            resolveRepA = r;
          })
        : new Promise<MeasureResult>((r) => {
            resolveLocB = r;
          })) as never,
  }));
  const repA = gate5.reposition();
  gate5.cancel();
  let openedB = false;
  const locB = gate5.locate(() => {
    openedB = true;
  });
  resolveLocB(bounds(590, 80));
  await locB;
  expect(openedB).toBe(true);
  expect(gate5.spot()).toEqual({ x: 590, width: 80 });
  resolveRepA(bounds(24, 80));
  await repA;
  expect(gate5.spot()).toEqual({ x: 590, width: 80 });
});

test("T207: the agent menu's choices read a catalog's names once, however many models are enabled", () => {
  let reads = 0;
  const ids = Array.from({ length: 200 }, (_, i) => `m${i}`);
  const agent = mkAgent("big", "Big", { models: ids });
  const models = ids.map((id, i) => ({ id, get name() { return (reads++, i < 2 ? "Twin" : `Model ${i}`); } }));
  const choices = agentChoices([{ ...agent, catalog: { models, current: null, levels: [] } }]);
  expect(choices.slice(0, 3).map((c) => c.label)).toEqual(["m0", "m1", "Model 2"]);
  expect(reads).toBe(200);
});
