import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Create } from "../protocol/Create";
import type { Session } from "../protocol/Session";
import { newDraft } from "./draft";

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
