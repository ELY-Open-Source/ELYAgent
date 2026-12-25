import { signal } from "nsh";
import { expect, open, test, type AccessibilityNode } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import type { Status } from "../protocol/Status";
import type { DeleteTarget } from "../session/DeleteDialog";
import type { SettingsNav } from "../settings/SettingsNav";
import { appCommands, type AppCommandDeps } from "./app";
import { COMMANDS, DEFAULT_KEYS, type CommandId } from "./shortcuts";

const BOTH = [false, true];

test("I66 property (every state): a command can run only while what it acts on is there: rename its row, the session's commands and panel tabs a session with settings closed, New session a machine to start on, Stop a running turn; what runs is its own action", () => {
  let states = 0;
  for (const status of [null, "running", "waiting", "stuck", "done"] as const satisfies readonly (Status | null)[])
    for (const online of BOTH)
      for (const inSettings of BOTH)
        for (const row of BOTH)
          for (const canCreate of BOTH)
            for (const canContinue of BOTH)
              for (const flagged of BOTH) {
                states++;
                const did: string[] = [];
                const session = status === null ? null : ({ id: "s", status, pinned: flagged, archived: flagged, workers: flagged ? [{}] : [] } as unknown as Session);
                const deleting = signal<DeleteTarget | null>(null);
                const deps = {
                  selected: () => (session ? { machine: "m", session: "s", thread: "main" } : null),
                  session: () => session,
                  online: () => online,
                  canContinue: () => canContinue,
                  dockOpen: () => flagged,
                  setDock: (open: boolean, mode?: string) => void did.push(`dock ${open} ${mode ?? "its tab"}`),
                  settings: { wanted: () => inSettings, select: (tab) => void did.push(`page ${tab}`), show: (tab) => void did.push(`page ${tab}`) } as SettingsNav,
                  toggleSettings: () => void did.push("settings"),
                  canCreate: () => canCreate,
                  startNewSession: () => void did.push("new"),
                  openAutomations: () => void did.push("automations"),
                  stopTurn: async () => void did.push("stop"),
                  resume: () => void did.push("continue"),
                  deleteTarget: deleting,
                  tree: () => ({
                    search: () => void did.push("search"),
                    shows: (machine: string, id: string) => row && machine === "m" && id === "s",
                    rename: (machine: string, id: string) => void did.push(`rename ${machine}/${id}`),
                    update: (at: { machine: string; session: string }, change: object) => void did.push(`update ${at.machine}/${at.session} ${JSON.stringify(change)}`),
                  }),
                  palette: signal(false),
                  recent: { others: () => (row ? [{}] : []), step: (by: number) => void did.push(`step ${by}`) },
                  history: { can: (by: number) => (by < 0 ? row : canCreate), step: (by: number) => void did.push(`history ${by}`) },
                  toggleSidebar: flagged ? () => void did.push("sidebar") : undefined,
                } as unknown as AppCommandDeps;
                const commands = appCommands(deps);
                const at = `${status} online=${online} settings=${inSettings} row=${row} create=${canCreate} continue=${canContinue} flagged=${flagged}`;
                const there = session !== null && !inSettings;
                const reachable = session !== null && online;
                const rule: Partial<Record<CommandId, [boolean, string]>> = {
                  new: [canCreate, "new"],
                  search: [!inSettings, "search"],
                  next_session: [row, "step 1"],
                  previous_session: [row, "step -1"],
                  back: [row, "history -1"],
                  forward: [canCreate, "history 1"],
                  sidebar: [flagged && !inSettings, "sidebar"],
                  panel: [there, `dock ${!flagged} its tab`],
                  changes: [there, "dock true changes"],
                  files: [there, "dock true files"],
                  workers: [there && flagged, "dock true workers"],
                  followup: [there, "dock true followup"],
                  stop: [reachable && status === "running", "stop"],
                  continue: [status === "stuck" && canContinue, "continue"],
                  rename: [reachable && row, "rename m/s"],
                  pin: [reachable && !inSettings, `update m/s ${JSON.stringify({ pinned: !flagged })}`],
                  archive: [reachable && !inSettings, `update m/s ${JSON.stringify({ archived: !flagged })}`],
                };
                for (const [id, [can, action]] of Object.entries(rule) as [CommandId, [boolean, string]][]) {
                  expect([at, id, commands[id].can()]).toEqual([at, id, can]);
                  if (!can) continue;
                  did.length = 0;
                  commands[id].run();
                  expect([at, id, did]).toEqual([at, id, [action]]);
                }
              }
  expect(states).toBe((1 + 4) * 2 ** 6);
});

test("I66 property: the palette lists the commands that can run and match, never itself; the chosen one keeps its id over pushes and its row whole in view, Return runs it only if it can and still reads as chosen; shortcuts rest under a dialog, and a stored keystroke the system reserves is reported on its command alone", async () => {
  await forAll(8, async (rng, log) => {
    const others: CommandId[] = COMMANDS.filter((id) => id !== "palette");
    const reserved = rng.pick(others);
    const app = await open("./Palette.props.fixture.tsx", { width: 920, height: 640, platform: "windows", storage: { "settings.shortcuts": JSON.stringify({ [reserved]: "mod+q" }) } });
    const label = (id: string) => app.accessibility(id)!.label ?? "";
    await app.waitUntil(() => label("id:broken") !== "");
    log.push(`mod+q on ${reserved}`);
    expect(label("id:broken")).toBe(reserved);

    const states = Object.fromEntries(COMMANDS.map((id) => [id, { can: true, label: `Run ${id}` }]));
    let shown = false;
    let dialog = false;
    let query = "";
    let pushed = false;
    let chosen = null as { id: CommandId; label: string } | null;
    const ran: string[] = [];
    const rows = () => others.filter((id) => states[id].can && states[id].label.toLowerCase().includes(query));
    const choose = (id: CommandId | undefined) => (chosen = id === undefined ? null : { id, label: states[id].label });
    for (let step = 0; step < 24; step++) {
      // Return often follows a push that changed the chosen command itself.
      const op = pushed && rng.int(0, 3) !== 0 ? 5 : rng.int(0, 9);
      pushed = false;
      if (op <= 1) {
        pushed = chosen !== null && rng.int(0, 2) !== 0;
        const id = pushed ? chosen!.id : rng.pick(others);
        states[id] = rng.bool() ? { ...states[id], can: !states[id].can } : { ...states[id], label: states[id].label === `Run ${id}` ? `Undo ${id}` : `Run ${id}` };
        log.push(`push ${id} ${states[id].can} ${states[id].label}`);
        await app.host.send("push", { [id]: states[id] });
      } else if (!shown) {
        if (op === 2) {
          dialog = !dialog;
          log.push(`dialog ${dialog}`);
          await app.host.send("dialog", dialog);
        } else if (op <= 5) {
          const id = rng.pick(others.filter((x) => DEFAULT_KEYS[x] !== null && x !== reserved));
          log.push(`key of ${id}`);
          await app.keyboard.press(DEFAULT_KEYS[id]!);
          if (!dialog && states[id].can) ran.push(id);
        } else if (!dialog) {
          log.push("open");
          await app.keyboard.press("mod+k");
          await app.waitFor("id:palette-field");
          [shown, query] = [true, ""];
          choose(rows()[0]);
        }
      } else if (op === 2) {
        const next = rng.pick(["", "e", "run", "undo", "page", "zz"]);
        log.push(`query "${next}"`);
        if (query) await app.clear("id:palette-field");
        if (next) await app.type("id:palette-field", next);
        if (query || next) {
          query = next;
          choose(rows()[0]);
        }
      } else if (op === 3) {
        const id = rng.pick(others.filter((x) => DEFAULT_KEYS[x] !== null && x !== reserved));
        log.push(`key of ${id}`);
        await app.keyboard.press(DEFAULT_KEYS[id]!);
      } else if (op === 4) {
        log.push("close");
        await app.keyboard.press("mod+k");
        shown = false;
      } else if (op <= 6) {
        log.push("return");
        await app.keyboard.press("enter");
        const now = chosen;
        if (now && rows().includes(now.id) && states[now.id].label === now.label) {
          ran.push(now.id);
          shown = false;
        }
      } else {
        const by = rng.bool() ? 1 : -1;
        const times = rng.int(1, 9);
        log.push(`${by > 0 ? "down" : "up"} x${times}`);
        for (let i = 0; i < times; i++) {
          await app.keyboard.press(by > 0 ? "down" : "up");
          const list = rows();
          const from = list.indexOf(chosen?.id as CommandId);
          if (list.length) choose(from < 0 ? list[by > 0 ? 0 : list.length - 1] : list[(from + by + list.length) % list.length]);
        }
      }
      if (!shown) chosen = null;
      await app.waitUntil(() => (app.count("id:palette-field") === 1) === shown).catch((e: unknown) => {
        throw new Error(`the palette is ${shown ? "not " : ""}open: ${e}`);
      });
      expect([log.join(), label("id:ran")]).toEqual([log.join(), ran.join(",")]);
      if (!shown) continue;
      const list = rows();
      const seen: string[] = [];
      const walk = (n: AccessibilityNode) => {
        if (n.role === "button") seen.push(`${n.name}${n.selected ? " *" : ""}`);
        n.children.forEach(walk);
      };
      const shownRows = app.accessibility("id:palette-rows");
      if (shownRows) walk(shownRows);
      expect([log.join(), seen]).toEqual([log.join(), list.map((id) => `${states[id].label}${id === chosen?.id ? " *" : ""}`)]);
      if (chosen && list.includes(chosen.id)) {
        const [row, view] = [app.layout(`id:palette:${chosen.id}`)!, app.layout("id:palette-rows")!];
        const where = `${chosen.id} at ${row.y}+${row.height} in ${view.y}+${view.height}`;
        expect([log.join(), where, row.y >= view.y - 0.5 && row.y + row.height <= view.y + view.height + 0.5]).toEqual([log.join(), where, true]);
      }
    }
    app.dispose();
  });
}, 300_000);
