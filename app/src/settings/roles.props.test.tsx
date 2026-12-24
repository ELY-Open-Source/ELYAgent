import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

test("I65 property: over two machines and agents lists that answer late or fail, the workflows page offers an agent and Duplicate exactly while that machine's newest list, or its cached last one before any newer answer, is a good one; a copy keeps its role's agent and model, and a press on an empty picker asks again unless a list is on its way", async () => {
  const seen = tally("a list fails", "an older answer after a newer ask", "a list lands for the machine not shown", "shown from the cache", "back on a machine whose last list failed", "an empty picker pressed while a list is on its way", "an empty picker asks again", "copied");
  await forAll(14, async (rng, log) => {
    const app = await open("./Roles.props.fixture.tsx", { width: 1000, height: 800, platform: "windows" });
    await app.waitFor("id:workflow-editor");
    const machines = new Map(["a", "b"].map((m) => [m, { newest: -1, waits: false, failed: false, cached: false }]));
    const calls: string[] = [];
    const pending: number[] = [];
    let at = "a";
    let [known, loaded] = [false, false];
    const take = () => {
      const all = app.accessibility("id:calls")!.label!.split(",");
      const fresh = all.slice(calls.length);
      for (const m of fresh) {
        const i = calls.push(m) - 1;
        pending.push(i);
        Object.assign(machines.get(m)!, { newest: i, waits: true });
      }
      return fresh;
    };
    const answers = () => JSON.parse(app.accessibility("id:answers")!.label!) as { i: number; ok: boolean }[];
    const look = () => ({ agent: app.shows("text:Codex"), copy: app.enabled("id:workflow-duplicate") });
    /** The answers so far that were their machine's newest, in order. */
    const landed: { machine: string; ok: boolean }[] = [];
    expect(take()).toEqual(["a"]);
    for (let step = 0; step < 30; step++) {
      const op = rng.pick(["settle", "settle", "settle", "machine", "press", "press", "copy"]);
      const here = machines.get(at)!;
      const [sent, answered, before] = [calls.length, answers(), look()];
      if (op === "settle" && pending.length) {
        const [i] = pending.splice(rng.int(0, pending.length - 1), 1);
        const ok = rng.int(0, 2) > 0;
        const m = machines.get(calls[i])!;
        log.push(`${calls[i]}#${i} ${ok ? "ok" : "fails"}`);
        if (m.newest === i) {
          Object.assign(m, { waits: false, failed: !ok, cached: m.cached || ok });
          if (calls[i] === at) [known, loaded] = [ok, loaded || ok];
        }
        await app.host.send("settle", { i, ok });
      } else if (op === "machine") {
        at = at === "a" ? "b" : "a";
        log.push(`to ${at}`);
        const next = machines.get(at)!;
        known = loaded = next.cached && !next.failed;
        await app.host.send("machine", at);
        expect(take()).toEqual([at]);
      } else if (op === "press" && !known) {
        log.push("press the empty picker");
        const due = here.waits ? [] : [at];
        const waits = !answered.some((a) => a.i === calls.lastIndexOf(at));
        const pressed = await app.press("label:Agent").then(() => true);
        expect(take()).toEqual(due);
        seen.saw("an empty picker pressed while a list is on its way", pressed && waits && calls.length === sent);
        seen.saw("an empty picker asks again", calls.length > sent);
      } else if (op === "copy" && known && loaded) {
        log.push("copy");
        await app.press("id:workflow-duplicate");
        const copied = [app.shows("id:workflow-cancel"), app.shows("text:Codex"), app.shows("text:gpt")];
        expect(copied).toEqual([true, true, true]);
        seen.saw("copied", copied.every(Boolean));
        await app.press("id:workflow-cancel");
      }
      const failed = machines.get(at)!.failed;
      const now = look();
      expect(now).toEqual({ agent: known, copy: loaded && !failed });
      const answer = answers().at(answered.length);
      const of = answer && calls[answer.i];
      const newest = answer && calls.lastIndexOf(of!) === answer.i;
      const shown = calls.at(-1)!;
      const turned = calls.length > sent && shown !== calls[sent - 1];
      const same = now.agent === before.agent && now.copy === before.copy;
      if (newest) landed.push({ machine: of!, ok: answer.ok });
      const past = landed.filter((l) => l.machine === shown);
      seen.saw("a list fails", newest && !answer.ok && of === shown && !now.copy);
      seen.saw("an older answer after a newer ask", answer && !newest && same);
      seen.saw("a list lands for the machine not shown", newest && answer.ok && of !== shown && same);
      seen.saw("shown from the cache", turned && now.agent);
      seen.saw("back on a machine whose last list failed", turned && !now.agent && past.some((l) => l.ok) && !past.at(-1)!.ok);
    }
  });
  seen.all();
}, 60_000);
