import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { Worker } from "../protocol/Worker";
import type { PanelMode } from "./model";

type Box = { x: number; y: number; width: number; height: number };
const show = (b: Box) => `${b.x},${b.y} ${b.width}x${b.height}`;
const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-";

test("I69, I70 property: at any dock size, tab order and content: the body's insets are equal on all four sides, the underline rests under the open tab, a Worker's row keeps its agent beside a role of at most 60%, the git area takes at most half and scrolls, and the follow-up field shows no label and keeps its borderless Ask key inside", async () => {
  const app = await open("./Dock.props.fixture.tsx", { width: 900, height: 700, platform: "windows", host: {}, clock: {} });
  await app.waitFor("id:dock-panel");
  app.clock!.pause();
  let reads = 0;
  let turn = 0;
  const seen = tally("switched while the underline moves", "no Worker", "Workers", "a role longer than its share", "a git area past half the panel", "a git area that fits", "a question of many lines", "an empty question", "the narrowest dock");
  await forAll(16, async (rng, log) => {
    const width = turn++ === 0 ? 240 : rng.int(240, 800);
    const height = turn === 1 ? 236 : rng.int(236, 1000);
    const word = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? "r" : rng.pick([...CHARS]))).join("");
    const workers: Worker[] = Array.from({ length: rng.pick([0, 0, 1, 3]) }, (_, i) => ({ role: { name: `${word(rng.pick([4, 20, 60]))}${i}`, agent: word(rng.int(6, 40)), model: rng.bool() ? word(rng.int(4, 40)) : null } }));
    const git = rng.pick([4, 40, 300, 2000]);
    const lines = turn === 1 ? 20 : rng.pick([0, 1, 2, 5, 20]);
    log.push(`dock ${width} in ${height}, ${workers.length} workers, git ${git}, ${lines} lines`);
    const same = (what: string, got: unknown, want: unknown) => expect([log.join(), what, got]).toEqual([log.join(), what, want]);
    await app.setViewport(900, height);
    await app.host.send("show", { width, workers, git });
    const modes: PanelMode[] = workers.length ? ["changes", "files", "workers", "followup"] : ["changes", "files", "followup"];

    const pill = async () => {
      await app.host.send("pill", ++reads);
      await app.waitFor(`text:/^pill:${reads}:/`);
      return app.texts().find((s) => s.startsWith("pill:"))!;
    };
    const opened = () => modes.filter((m) => app.accessibility(`id:panel-tab-${m}`)!.selected);
    let midway = false;
    // Switched while earlier switches still move, the underline ends under the last one.
    for (let i = 0; i < 6; i++) {
      const mode = rng.pick(modes);
      log.push(mode);
      const [from, at] = [opened()[0], Number((await pill()).split(":")[2])];
      if (rng.bool()) await app.press(`id:panel-tab-${mode}`);
      else await app.host.send("mode", mode);
      midway ||= !Number.isInteger(at) && opened()[0] !== from;
      await app.clock!.runFor(rng.pick([0, 20, 60]));
      if (i % 3 < 2) continue;
      await app.clock!.runFor(400);
      same("underline", await pill(), `pill:${reads}:${modes.indexOf(mode)}`);
      same("open tab", opened(), [mode]);
      seen.saw("switched while the underline moves", midway);
      midway = false;
    }
    const dock = app.layout("id:dock-panel")!;
    const bar = app.layout("id:panel-tabs")!;
    const tabs = modes.map((m) => app.layout(`id:panel-tab-${m}`)!);
    same("tabs share the bar", tabs.map((t) => [t.x - bar.x, t.width]), tabs.map((_, i) => [(bar.width / modes.length) * i, bar.width / modes.length]));
    const [left, right] = [bar.x - (dock.x + 1), dock.x + dock.width - (bar.x + bar.width)];
    same(`header insets ${left}, ${right}`, right - left >= 0 && right - left < modes.length, true);

    await app.host.send("mode", "files");
    await app.waitFor("id:filler");
    const head = app.layout("id:panel-header")!;
    const filler = app.layout("id:filler")!;
    const inset = filler.x - (dock.x + 1);
    same("body insets", [filler.y - (head.y + head.height), dock.x + dock.width - (filler.x + filler.width), dock.y + dock.height - (filler.y + filler.height)], [inset, inset, inset]);
    same("header and body share an inset", left, inset);

    await app.host.send("mode", "changes");
    await app.waitFor("id:git-scroll");
    await app.waitFor("id:changes-empty");
    const panel = app.layout("id:changes-panel")!;
    const area = app.layout("id:git-scroll")!;
    same(`git area ${show(area)} of ${show(panel)}`, area.height <= Math.max(64, panel.height / 2) + 0.5 && area.y + area.height <= panel.y + panel.height + 0.5, true);
    const held = app.layout("id:git")!.height > area.height + 0.5;
    seen.saw("Workers", app.count("id:panel-tab-workers") > 0);
    seen.saw("no Worker", app.count("id:panel-tab-workers") === 0);
    seen.saw("the narrowest dock", dock.width === 240);
    seen.saw("a git area past half the panel", held);
    seen.saw("a git area that fits", !held);
    if (git > area.height) await app.scroll("id:git-scroll", git - area.height);

    if (workers.length) {
      await app.host.send("mode", "workers");
      for (const w of workers) {
        await app.waitFor(`id:worker-open:${w.role.name}`);
        const row = app.layout(`id:worker-open:${w.role.name}`)!;
        const role = app.layout(`id:worker-open:${w.role.name} >> text:${w.role.name}`)!;
        const agent = app.layout(`id:worker-open:${w.role.name} >> text:${[w.role.agent, ...(w.role.model ? [w.role.model] : [])].join(" · ")}`)!;
        same(`role ${show(role)} and agent ${show(agent)} in ${show(row)}`, role.width <= row.width * 0.6 + 0.5 && agent.x >= role.x + role.width && agent.width >= 24 && agent.x + agent.width <= row.x + row.width && row.x + row.width <= dock.x + dock.width, true);
        seen.saw("a role longer than its share", role.width >= (row.width - 16) * 0.6 - 1);
      }
    }

    await app.host.send("mode", "followup");
    await app.waitFor("id:followup-input");
    if (app.value("id:followup-input")) await app.clear("id:followup-input");
    const borders = app.viewStyle("id:followup-ask")!.borderWidths ?? [0];
    same("no box around the Ask key that cannot be pressed", [app.enabled("id:followup-ask"), borders.every((w) => w === 0)], [false, true]);
    if (lines) await app.type("id:followup-input", Array.from({ length: lines }, (_, i) => `q${i}`).join("\n"));
    await app.clock!.runFor(50);
    const body = app.layout("id:panel-body")!;
    const [input, ask] = [app.layout("id:followup-input")!, app.layout("id:followup-ask")!];
    same("the field's name", app.accessibility("id:followup-input")!.label, "Follow-up question");
    same("no label on screen", app.texts().filter((s) => /^follow-up question$/i.test(s)), []);
    same(`Ask ${show(ask)} and field ${show(input)} in ${show(body)}`, [body.x + body.width - (ask.x + ask.width), body.y + body.height - (ask.y + ask.height), input.x - body.x, input.height >= 40, input.y >= body.y], [inset, inset, inset, true, true]);
    const typed = app.value("id:followup-input") ?? "";
    seen.saw("a question of many lines", typed.split("\n").length === 20);
    seen.saw("an empty question", typed === "");
  });
  seen.all();
}, 300_000);
