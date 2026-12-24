import { expect, open, test, type App } from "nsh/test";
import type { MobileConnState } from "../net/mobile";
import { forAll, type Rng } from "../prop";
import { tally } from "../tally";

type Box = { x: number; y: number; width: number; height: number };
const show = (b: Box) => `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}`;
const word = (rng: Rng, n: number) => Array.from({ length: n }, (_, i) => rng.pick([..."abcdefghijklmnopqrstuvwxyz0123456789-".slice(0, i === 0 ? 26 : 37)])).join("");
const LENGTHS = [1, 8, 24, 64];

/** The named views that are there lie whole across `width`, uncut, and no two of them overlap. */
function apart(app: App, at: string, ids: string[], width: number) {
  const seen: { id: string; box: Box }[] = [];
  for (const id of ids) {
    if (app.count(`id:${id}`) === 0) continue;
    const box = app.layout(`id:${id}`)!;
    const where = `${id} at ${show(box)} of ${width}`;
    expect([at, where, box.width > 0 && box.height > 0 && box.x >= -0.5 && box.x + box.width <= width + 0.5]).toEqual([at, where, true]);
    for (const o of seen) {
      const over = Math.min(box.x + box.width, o.box.x + o.box.width) - Math.max(box.x, o.box.x) > 0.5 && Math.min(box.y + box.height, o.box.y + o.box.height) - Math.max(box.y, o.box.y) > 0.5;
      expect([at, `${where} over ${o.id} at ${show(o.box)}`, over]).toEqual([at, `${where} over ${o.id} at ${show(o.box)}`, false]);
    }
    seen.push({ id, box });
  }
  return seen;
}

test("I69 property: from 320 pt up and for names of 1 to 64 characters, the settings header, the agents' rows and the workflows' pills and roles lie apart and whole across the screen, on a phone and in a narrow desktop pane", async () => {
  const seen = tally("phone: agents", "phone: workflows", "desktop: agents", "desktop: workflows", "a name of 1", "a name of 64", "several machines", "one machine", "an agent that is not installed", "a role with a model and a level", "the narrowest phone", "the narrowest pane");
  for (const phone of [true, false]) {
    const app = await open("./Narrow.props.fixture.tsx", { width: 400, height: 1400, platform: phone ? "ios" : "windows", host: {}, clock: {} });
    let turn = 0;
    await forAll(14, async (rng, log) => {
      const first = turn++ < 2;
      const width = first ? (phone ? 320 : 390) : phone ? rng.int(320, 430) : rng.int(390, 900);
      const tab = turn % 2 ? ("agents" as const) : ("workflows" as const);
      const len = () => (first ? 64 : rng.pick(LENGTHS));
      const machines = Array.from({ length: first ? 2 : rng.int(1, 3) }, (_, i) => ({ id: `m${i}`, name: word(rng, len()), online: true }));
      const agents = Array.from({ length: rng.int(1, 3) }, (_, i) => ({
        decl: { id: `a${i}`, name: word(rng, len()), detect: "x", command: ["x"] },
        builtin: rng.bool(),
        found: rng.int(0, 3) ? { id: `a${i}`, path: "/x", version: { Ok: `${word(rng, rng.pick([3, 40]))} 1.2.3` } } : null,
        enabled: { on: rng.bool(), models: ["m"], manual: [] },
        checks: null,
        fit: rng.pick(["worker", "main_only", null]),
        checking: false,
        login: rng.bool(),
      }));
      const workflows = Array.from({ length: rng.int(1, 4) }, (_, i) => ({
        name: `${word(rng, len())}${i}`.slice(-64),
        roles: Array.from({ length: rng.int(1, 3) }, () => ({ name: word(rng, len()), agent: "a0", model: rng.bool() ? word(rng, len()) : null, level: rng.bool() ? word(rng, rng.pick([3, 20])) : null })),
        prompt: "p",
        default: i === 0,
        builtin: i === 0,
      }));
      // Mostly an agent that can be picked, as only its roles show a model and a level.
      if (tab === "workflows" && rng.int(0, 3) > 0) Object.assign(agents[0], { fit: "worker", enabled: { on: true, models: ["m", ...workflows[0].roles.flatMap((r) => r.model ?? [])], manual: [] } });
      log.push(`${phone ? "phone" : "desktop"} ${width} ${tab}: machines ${machines.map((m) => m.name)}; agents ${agents.map((a) => a.decl.name)}; workflows ${workflows.map((w) => w.name)}`);
      const at = log.join();
      await app.setViewport(width, 1400);
      await app.host.send("show", { id: turn, tab, back: phone, machines, agents, workflows, empty: null });
      await app.waitFor(tab === "agents" ? "id:agent-row-a0" : "id:workflow-editor");
      await app.clock!.runFor(600);
      const header = apart(app, at, ["settings-page-back", "settings-page-title", "settings-machine-select"], width);
      expect([at, header.map((h) => h.id)]).toEqual([at, [...(phone ? ["settings-page-back"] : []), "settings-page-title", ...(machines.length > 1 ? ["settings-machine-select"] : [])]]);
      const title = header.find((h) => h.id === "settings-page-title")!.box;
      expect([at, `title ${show(title)}`, title.width >= 60]).toEqual([at, `title ${show(title)}`, true]);
      if (tab === "agents") {
        for (const a of agents) {
          const id = a.decl.id;
          const parts = apart(app, at, ["name", "version", "fit", "models-btn", "remove", "enable"].map((p) => `agent-${p}-${id}`), width);
          const name = parts.find((p) => p.id === `agent-name-${id}`)!.box;
          expect([at, `${id}'s name ${show(name)}`, name.width >= Math.min(48, a.decl.name.length * 4)]).toEqual([at, `${id}'s name ${show(name)}`, true]);
        }
        apart(app, at, agents.map((a) => `agent-row-${a.decl.id}`), width);
      } else {
        apart(app, at, [...workflows.map((w) => `workflow-item-${w.name}`), "workflows-new"], width);
        apart(app, at, ["workflow-name", "workflow-save", "workflow-set-default", "workflow-duplicate", "workflow-delete", "workflow-cancel"], width);
        const cells = Array.from({ length: 6 }, (_, r) => ["name", "agent", "model", "level", "remove"].map((p) => `workflow-role-${p}-${r}`)).flat();
        const roles = apart(app, at, cells, width);
        expect([at, "role cells", roles.length > 0]).toEqual([at, "role cells", true]);
        // The rows are numbered from 1. A name of 8 characters or more keeps room for a readable part of it.
        for (const [r, role] of workflows[0].roles.entries()) {
          for (const [part, text] of [["name", role.name], ["agent", agents[0].decl.name]] as const) {
            const cell = roles.find((c) => c.id === `workflow-role-${part}-${r + 1}`);
            if (cell && text.length >= 8) expect([at, `${cell.id} ${show(cell.box)}`, cell.box.width >= 56]).toEqual([at, `${cell.id} ${show(cell.box)}`, true]);
          }
        }
      }
      const texts = app.texts();
      const roles = workflows[0].roles.map((r, i) => ({ ...r, id: `id:workflow-role-model-${i + 1}`, level_id: `id:workflow-role-level-${i + 1}`, shown: app.count(`id:workflow-role-name-${i + 1}`) ? app.value(`id:workflow-role-name-${i + 1}`) : null }));
      const onPage = { agents: app.count("id:agent-row-a0") > 0, workflows: app.count("id:workflow-editor") > 0 };
      const names = onPage.agents ? agents.map((a) => a.decl.name).filter((n) => texts.includes(n)) : roles.map((r) => r.shown ?? "");
      const has = (id: string) => header.some((h) => h.id === id);
      const wide = app.layout("id:fixture")!.width;
      seen.saw("phone: agents", has("settings-page-back") && onPage.agents);
      seen.saw("phone: workflows", has("settings-page-back") && onPage.workflows);
      seen.saw("desktop: agents", !has("settings-page-back") && onPage.agents);
      seen.saw("desktop: workflows", !has("settings-page-back") && onPage.workflows);
      seen.saw("several machines", has("settings-machine-select"));
      seen.saw("one machine", !has("settings-machine-select"));
      seen.saw("the narrowest phone", has("settings-page-back") && wide === 320);
      seen.saw("the narrowest pane", !has("settings-page-back") && wide === 390);
      seen.saw("a name of 1", names.some((n) => n.length === 1));
      seen.saw("a name of 64", names.some((n) => n.length === 64));
      seen.saw("an agent that is not installed", agents.some((a) => app.count(`id:agent-version-${a.decl.id}`) > 0 && app.accessibility(`id:agent-version-${a.decl.id}`)!.label === "Not installed"));
      seen.saw("a role with a model and a level", roles.some((r) => r.model && r.level && app.count(`${r.id} >> text:${r.model}`) > 0 && app.count(`${r.level_id} >> text:${r.level}`) > 0));
    });
  }
  seen.all();
}, 300_000);

test("I69 property (every state): with no sessions listed, a phone in any connection state, with or without a machine online, shows a title and a next action that can be pressed, inside a screen 320 or 430 wide", async () => {
  const app = await open("./Narrow.props.fixture.tsx", { width: 320, height: 640, platform: "ios", host: {}, clock: {} });
  let id = 0;
  for (const state of ["unlinked", "connecting", "reconnecting", "open", "revoked", "expired"] as const satisfies readonly MobileConnState[])
    for (const online of [0, 1])
      for (const width of [320, 430]) {
        const at = `${state}, ${online} online, ${width}`;
        await app.setViewport(width, 640);
        await app.host.send("show", { id: ++id, tab: "agents", back: false, machines: [], agents: [], workflows: [], empty: { state, online } });
        await app.waitFor("id:mobile-empty-title");
        await app.clock!.runFor(100);
        const actions = apart(app, at, ["mobile-empty-title", "mobile-empty-connect", "mobile-empty-retry", "mobile-empty-new"], width).slice(1);
        expect([at, "actions", actions.length > 0]).toEqual([at, "actions", true]);
        for (const a of actions) {
          const before = Number(app.accessibility("id:pressed")!.label!.slice(8));
          await app.press(`id:${a.id}`);
          expect([at, a.id, app.accessibility("id:pressed")!.label]).toEqual([at, a.id, `pressed:${before + 1}`]);
        }
      }
  expect(id).toBe(6 * 2 * 2);
}, 60_000);
