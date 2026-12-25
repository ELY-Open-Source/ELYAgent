import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const VIEW = { width: 900, height: 1600, platform: "windows" } as const;
const label = (app: App, id: string) => app.accessibility(`id:${id}`)!.label ?? "";
type Agent = { on: boolean; manual: string[]; command: number; version: number };
type Answer = { i: number; why: string; own: string };
/** The declaration's part of a self's name. */
const decl = (self: string) => self.split("-")[0];
const copy = (all: Record<string, Agent>): Record<string, Agent> => JSON.parse(JSON.stringify(all));
type Seen = [id: string, on: boolean, models: string[], manual: string[], own: string];

test("I54 I44 I65 property: through switches, models added, upgrades, new declarations, refreshes and catalogs that answer late, the agents page and the composer show one list, no model of an earlier version or declaration, a failure only while its agent is as it was asked, and never lose a typed model", async () => {
  const seen = tally("an add's failure shown", "an add's failure dropped, the agent having changed", "an upgrade while an update is on its way", "declared anew", "changed while its catalog is read", "a catalog of an earlier self lands", "Return again meanwhile", "an agent switched", "a model added", "the list refreshed");
  await forAll(7, async (rng, log) => {
    const app = await open("./Listed.props.fixture.tsx", { ...VIEW, clock: {} });
    await app.waitFor("id:agent-row-claude");
    const server: Record<string, Agent> = Object.fromEntries(["claude", "mine", "other"].map((id) => [id, { on: true, manual: ["base"], command: 1, version: 1 }]));
    const own = (a: { command: number; version: number }) => `v${a.command}-${a.version}.0.0`;
    let shown = copy(server);
    const calls: string[] = [];
    /** The self of its agent shown as each call was made. */
    const from: (string | undefined)[] = [];
    const look = () => ({
      agents: new Map((JSON.parse(label(app, "composer")) as Seen[]).map(([who, on, , manual, self]) => [who, { on, manual: manual.length, self }])),
      answers: JSON.parse(label(app, "answers")) as Answer[],
      lists: Number(label(app, "lists")),
      failed: ["claude", "mine"].filter((who) => app.count(`id:agent-models-error-${who}`) > 0),
      busy: ["claude", "mine"].filter((who) => !app.enabled(`id:agent-add-model-${who}`)),
    });
    const pending: number[] = [];
    const busy = new Map<string, { i: number; own: string; apply: () => void }>();
    const load = new Map<string, { i: number; own: string }>();
    const field = new Map([["claude", ""], ["mine", ""]]);
    const failed = new Set<string>();
    const old = new Set<string>();
    let made = 0;
    const take = () => {
      for (const c of label(app, "calls").split("\n").filter(Boolean).slice(calls.length)) {
        const i = calls.push(c) - 1;
        pending.push(i);
        const id = c.startsWith("catalog ") ? c.slice(8) : null;
        from.push(look().agents.get(id ?? (JSON.parse(c) as { agent: string }).agent)?.self);
        if (!id) continue;
        load.set(id, { i, own: own(shown[id]) });
        failed.delete(id);
      }
    };
    /** The page read the list again: what an agent's earlier self failed at goes. */
    const listed = () => {
      for (const id of Object.keys(server)) {
        if (own(shown[id]) === own(server[id])) continue;
        old.add(own(shown[id]));
        failed.delete(id);
      }
      shown = copy(server);
    };
    for (const id of ["claude", "mine"]) {
      await app.press(`id:agent-models-btn-${id}`);
      await app.waitFor(`id:agent-manual-model-${id}`);
    }
    take();
    let was = look();
    for (let step = 0; step < 30; step++) {
      const sent = calls.length;
      const op = rng.pick(["settle", "settle", "settle", "add", "add", "switch", "change", "change", "refresh", "refresh", "load"]);
      // Mostly one whose update is on its way, as that is when a change of the agent counts.
      const id = rng.pick([...[...busy.keys()].filter((x) => x !== "other"), "claude", "mine"]);
      if (op === "settle" && pending.length) {
        const [i] = pending.splice(rng.int(0, pending.length - 1), 1);
        const why = rng.int(0, 2) === 0 ? `why ${step}` : "";
        log.push(`${calls[i]} ${why || "ok"}`);
        const update = [...busy].find(([, b]) => b.i === i);
        const read = [...load].find(([, l]) => l.i === i);
        if (update) {
          const [who, b] = update;
          busy.delete(who);
          if (!why) {
            b.apply();
            listed();
          } else if (who !== "other") {
            // An agent the page has shown change since the add has no failure to show.
            const same = own(shown[who]) === b.own;
            if (same) failed.add(who);
          }
        } else if (read && why && own(shown[read[0]]) === read[1].own) failed.add(read[0]);
        if (read) load.delete(read[0]);
        await app.host.send("settle", { i, why });
      } else if (op === "add" && !busy.has(id)) {
        const model = field.get(id) || `x${++made}`;
        log.push(`add ${model} to ${id}`);
        if (!field.get(id)) await app.type(`id:agent-manual-model-${id}`, model);
        field.set(id, model);
        failed.delete(id);
        await app.submit(`id:agent-manual-model-${id}`);
        // Return again while the first is on its way sends nothing and keeps the text.
        const again = await app.submit(`id:agent-manual-model-${id}`).then(() => true);
        busy.set(id, {
          i: calls.length,
          own: own(shown[id]),
          apply: () => {
            server[id].manual.push(model);
            field.set(id, "");
          },
        });
        const before = calls.length;
        take();
        expect(calls.slice(before)).toEqual([JSON.stringify({ op: "add_model", agent: id, model })]);
        seen.saw("Return again meanwhile", again && !app.enabled(`id:agent-manual-model-${id}`) && app.value(`id:agent-manual-model-${id}`) === model);
      } else if (op === "switch" && !busy.has("other")) {
        const on = !shown.other.on;
        log.push(`other ${on}`);
        busy.set("other", { i: calls.length, own: "", apply: () => (server.other.on = on) });
        await app.press("id:agent-enable-other");
        take();
      } else if (op === "change") {
        const what = rng.pick(["version", "version", "command"] as const);
        if (what === "command" && busy.has(id)) continue;
        log.push(`${id} new ${what}`);
        server[id][what]++;
        if (what === "command") server[id].manual = ["base"];
        await app.host.send("change", { id, what });
        if (rng.bool()) {
          log.push("refresh");
          await app.press("id:agents-refresh");
          listed();
        }
      } else if (op === "refresh") {
        log.push("refresh");
        await app.press("id:agents-refresh");
        listed();
        take();
      } else if (op === "load" && app.enabled(`id:agent-load-models-${id}`)) {
        log.push(`load ${id}`);
        await app.press(`id:agent-load-models-${id}`);
        take();
      }
      take();
      const composer = JSON.parse(label(app, "composer")) as Seen[];
      expect(composer.map(([who, on, , manual, name]) => [who, on, manual, name])).toEqual(Object.entries(shown).map(([who, a]) => [who, a.on, a.manual, own(a)]));
      expect(Object.keys(shown).map((who) => app.accessibility(`id:agent-enable-${who}`)!.checked)).toEqual(Object.values(shown).map((a) => String(a.on)));
      for (const who of ["claude", "mine"]) {
        expect([who, shown[who].manual.map((m) => app.count(`id:agent-model-${who}-${m}`))]).toEqual([who, shown[who].manual.map(() => 1)]);
        expect([who, [...old].filter((o) => o !== own(shown[who]) && app.count(`id:agent-model-${who}-${o}`) > 0)]).toEqual([who, []]);
        expect([who, app.value(`id:agent-manual-model-${who}`)]).toEqual([who, field.get(who)!]);
        expect([who, app.count(`id:agent-models-error-${who}`) > 0]).toEqual([who, failed.has(who)]);
      }
      const now = look();
      const self = (who: string) => now.agents.get(who)!.self;
      const all = [...now.agents.keys()];
      const changed = all.filter((who) => self(who) !== was.agents.get(who)!.self);
      const answer = now.answers.at(was.answers.length);
      const asked = answer && calls[answer.i];
      const adds = asked?.startsWith('{"op":"add_model"') ? (JSON.parse(asked) as { agent: string }).agent : null;
      const reads = asked?.startsWith("catalog ") ? asked.slice(8) : null;
      seen.saw("an add's failure shown", adds && answer!.why && !was.failed.includes(adds) && now.failed.includes(adds));
      seen.saw("an add's failure dropped, the agent having changed", adds && answer!.why && from[answer!.i] !== self(adds) && was.busy.includes(adds) && !now.busy.includes(adds) && !now.failed.includes(adds));
      seen.saw("a catalog of an earlier self lands", reads && !answer!.why && ![from[answer!.i], answer!.own].includes(self(reads)) && app.count(`id:agent-model-${reads}-${answer!.own}`) === 0);
      seen.saw("an upgrade while an update is on its way", changed.some((who) => was.busy.includes(who) && now.busy.includes(who) && decl(self(who)) === decl(was.agents.get(who)!.self)));
      seen.saw("declared anew", changed.some((who) => decl(self(who)) !== decl(was.agents.get(who)!.self)));
      seen.saw("changed while its catalog is read", changed.some((who) => calls.slice(0, sent).some((c, i) => c === `catalog ${who}` && !now.answers.some((a) => a.i === i))));
      seen.saw("an agent switched", all.some((who) => now.agents.get(who)!.on !== was.agents.get(who)!.on));
      seen.saw("a model added", all.some((who) => now.agents.get(who)!.manual > was.agents.get(who)!.manual));
      seen.saw("the list refreshed", !answer && now.lists > was.lists);
      was = now;
    }
  });
  seen.all();
}, 120_000);

test("I65 property: a model's switch keeps the focus through any refreshes, upgrades and models coming before it, so each Return switches it once more", async () => {
  const seen = tally("a refresh", "an upgrade", "a model coming before it", "another agent upgraded");
  await forAll(6, async (rng, log) => {
    const app = await open("./Listed.props.fixture.tsx", VIEW);
    await app.waitFor("id:agent-row-claude");
    await app.press("id:agent-models-btn-claude");
    await app.waitFor("id:agent-model-claude-base");
    const updates = () => label(app, "calls").split("\n").flatMap((c, i) => (c.startsWith("{") ? [[i, (JSON.parse(c) as { on: boolean }).on] as const] : []));
    await app.host.send("settle", { i: 0, why: "" });
    const look = () => {
      const agents = new Map((JSON.parse(label(app, "composer")) as Seen[]).map(([who, , , manual, self]) => [who, { at: manual.indexOf("base"), self }]));
      return { claude: agents.get("claude")!, other: agents.get("other")!, lists: Number(label(app, "lists")) };
    };
    let [was, now] = [look(), look()];
    // Rescan, Add, Models, the agent's switch, Refresh models, the catalog's own model, then `base`.
    for (let i = 0; i < 7; i++) await app.keyboard.press("tab");
    for (let n = 1; n <= 5; n++) {
      await app.keyboard.press("enter");
      expect(label(app, "calls").split("\n").at(-1)).toContain('"model":"base"');
      expect(updates().map(([, on]) => on)).toEqual(Array.from({ length: n }, (_, i) => i % 2 === 0));
      seen.saw("a refresh", now.lists > was.lists);
      seen.saw("an upgrade", now.claude.self !== was.claude.self);
      seen.saw("a model coming before it", now.claude.at > was.claude.at);
      seen.saw("another agent upgraded", now.other.self !== was.other.self);
      was = now;
      for (let k = rng.int(1, 3); k > 0; k--) {
        const what = rng.pick(["version", "grow", "other"] as const);
        log.push(what);
        if (what === "grow") await app.host.send("grow", `g${n}${k}`);
        else await app.host.send("change", { id: what === "other" ? "other" : "claude", what: "version" });
      }
      // The list read after the switch brings what changed meanwhile.
      await app.host.send("settle", { i: updates().at(-1)![0], why: "" });
      now = look();
    }
  });
  seen.all();
}, 60_000);

test("I65 property: while an agent is checked, or the last list failed, the list is read again a second later, until one answers with nothing to wait for", async () => {
  const seen = tally("a failed list", "a check going on", "a failure in the middle of a check");
  await forAll(8, async (rng, log) => {
    const app = await open("./Listed.props.fixture.tsx", { ...VIEW, clock: {} });
    await app.waitFor("id:agent-row-mine");
    const script = [...Array.from({ length: rng.int(0, 7) }, () => rng.pick(["fail", "checking", "fail"])), "done"];
    log.push(...script);
    await app.host.send("script", script);
    const before = Number(label(app, "lists"));
    await app.press("id:agents-refresh");
    for (let n = 1; n <= script.length; n++) {
      expect(Number(label(app, "lists")) - before).toBe(n);
      expect(app.count("id:agent-checking-mine") > 0).toBe(script.slice(0, n).findLast((s) => s !== "fail") === "checking");
      const [fails, checking] = [app.count("id:agents-error") > 0, app.count("id:agent-checking-mine") > 0];
      expect(fails).toBe(script[n - 1] === "fail");
      seen.saw("a failed list", fails);
      seen.saw("a check going on", checking);
      seen.saw("a failure in the middle of a check", fails && checking);
      await app.clock!.runFor(1000);
    }
    await app.clock!.runFor(5000);
    expect([Number(label(app, "lists")) - before, app.count("id:agents-error")]).toEqual([script.length, 0]);
  });
  seen.all();
}, 60_000);

test("B753: a page opened again while Enable all runs reads the list once more when the read after the changes fails, whether they were done or one was refused; it then shows the switches as they are, or the error when that read fails too, and reads again only a second later", async () => {
  for (const refused of [false, true]) {
    for (const fails of [0, 1, 2, 3]) {
      const app = await open("./Listed.props.fixture.tsx", { ...VIEW, clock: {} });
      await app.waitFor("id:agent-row-claude");
      await app.host.send("grow", "more");
      await app.press("id:agents-refresh");
      await app.press("id:agent-models-btn-claude");
      await app.host.send("settle", { i: 0, why: "" });
      const updates = () => label(app, "calls").split("\n").flatMap((c, i) => (c.startsWith("{") ? [i] : []));
      await app.press("id:agent-enable-all-claude");
      await app.host.send("reopen");
      await app.press("id:agent-models-btn-claude");
      const on = () => ["more", "base"].map((m) => app.accessibility(`id:agent-model-claude-${m}`)!.checked);
      expect(on()).toEqual(["false", "false"]);
      const before = Number(label(app, "lists"));
      await app.host.send("settle", { i: updates()[0], why: "" });
      await app.host.send("script", Array(fails).fill("fail"));
      for (let n = 1; !refused && n < updates().length; n++) await app.host.send("settle", { i: updates()[n], why: "" });
      if (refused) await app.host.send("settle", { i: updates()[1], why: "no" });
      const at = [refused, fails];
      const reads = () => Number(label(app, "lists")) - before;
      expect([at, reads(), app.count("id:agents-error")]).toEqual([at, Math.min(fails, 1) + 1, fails > 1 ? 1 : 0]);
      if (fails > 1) await app.clock!.runFor(1000 * (fails - 1));
      expect([at, reads(), app.count("id:agents-error")]).toEqual([at, fails + 1, 0]);
      const now = (JSON.parse(label(app, "composer")) as Seen[]).find(([who]) => who === "claude")!;
      expect([at, on()]).toEqual([at, now[3].map((m) => String(now[2].includes(m)))]);
      expect([at, now[2].length]).toEqual([at, refused ? 1 : 3]);
      await app.clock!.runFor(5000);
      expect([at, reads()]).toEqual([at, fails + 1]);
    }
  }
}, 60_000);
