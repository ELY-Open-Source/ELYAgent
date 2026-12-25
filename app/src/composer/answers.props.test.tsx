import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

test("I63 property: over switches between two sessions that both wait on the user, an answer or stop on its way holds back only its own request and the card it was given on, a request is never answered twice at once, and each shows its own last failure until it is answered again", async () => {
  const seen = tally("left with an answer on its way", "left with a stop on its way", "back on a request whose answer is on its way", "one free while the other session's waits", "a refusal lands in the other session", "two failures at once", "a failed request answered again");
  await forAll(80, async (rng, log) => {
    const app = await open("./Answers.props.fixture.tsx", { width: 700, height: 800, platform: "windows", clock: {} });
    await app.clock!.runFor(600);
    let session = "s";
    let online = true;
    let made = 3;
    const asks: Record<string, string[]> = { s: ["s1", "s2", "s3"], t: ["t1", "t2"] };
    const calls: string[] = [];
    const open_: number[] = [];
    const failures = new Map<string, string>();
    /** The answer or stop the card on screen waits for; a card made again waits for none of its own. */
    let card: number | null = null;
    const take = () => {
      const all = app.accessibility("id:calls")!.label!.split(",").filter(Boolean);
      const fresh = all.slice(calls.length);
      for (const c of fresh) open_.push((card = calls.push(c) - 1));
      return fresh;
    };
    const onScreen = () => asks[session].find((id) => app.count(`id:approval-option:${id}-yes`) > 0) ?? null;
    const owner = (call: string) => (call.startsWith("stop ") ? call[5] : call[0]);
    const errorShown = () => (app.count("id:approval-error") ? (app.accessibility("id:approval-error")!.name ?? "").split("\n").at(-1)! : null);
    /** Each request's failure as the card last showed it, and those refused while the card showed the other session. */
    const read = new Map<string, string>();
    const away = new Set<string>();
    const waits = (id: string) => open_.some((i) => calls[i] === id);
    for (let step = 0; step < 40; step++) {
      const id = onScreen();
      const free = id !== null && online && card === null && !waits(id);
      const op = rng.pick(["answer", "answer", "answer", "stop", "settle", "settle", "switch", "switch", "next", "online", "ask"]);
      if (op === "answer" && free) {
        log.push(`answer ${id}`);
        const failed = errorShown();
        failures.delete(id);
        await app.press(`id:approval-option:${id}-yes`);
        expect(take()).toEqual([id]);
        seen.saw("a failed request answered again", failed !== null && errorShown() === null);
      } else if (op === "stop" && free) {
        const again = open_.some((i) => calls[i] === `stop ${session}`);
        log.push(`stop ${session}`);
        await app.press("id:approval-stop");
        expect(take()).toEqual(again ? [] : [`stop ${session}`]);
      } else if (op === "settle" && open_.length) {
        const [i] = open_.splice(rng.int(0, open_.length - 1), 1);
        const why = rng.int(0, 2) ? `no ${step}` : "";
        log.push(`${calls[i]} ${why || "ok"}`);
        if (why && id !== null && id[0] !== owner(calls[i])) away.add(why);
        if (card === i) card = null;
        if (!calls[i].startsWith("stop")) {
          if (why) failures.set(calls[i], why);
          else asks[calls[i][0]] = asks[calls[i][0]].filter((x) => x !== calls[i]);
        }
        await app.host.send("settle", { i, why });
      } else if (op === "switch") {
        const held = id !== null && card !== null && !app.enabled(`id:approval-option:${id}-yes`) ? calls[card] : null;
        session = session === "s" ? "t" : "s";
        card = null;
        log.push(`to ${session}`);
        await app.host.send("session", session);
        const left = held !== null && app.count(`id:approval-option:${id}-yes`) === 0;
        expect(held === null || left).toBe(true);
        seen.saw("left with an answer on its way", left && !held.startsWith("stop"));
        seen.saw("left with a stop on its way", left && held.startsWith("stop"));
      } else if (op === "next" && asks[session].length > 1) {
        log.push("next");
        await app.press("id:approval-next");
      } else if (op === "online") {
        log.push(`online ${(online = !online)}`);
        await app.host.send("online", online);
      } else if (op === "ask") {
        const fresh = `${rng.pick(["s", "t"])}${++made}`;
        log.push(`ask ${fresh}`);
        asks[fresh[0]].push(fresh);
        await app.host.send("ask", fresh);
      }
      if (!asks[session].length) card = null;
      // A request just shown takes no answer yet.
      await app.clock!.runFor(600);
      const now = onScreen();
      expect(now === null).toBe(asks[session].length === 0);
      if (now === null) continue;
      const can = online && card === null && !waits(now);
      const failure = failures.get(now) ?? null;
      const [enabled, shown] = [app.enabled(`id:approval-option:${now}-yes`), errorShown()];
      expect([now, enabled, app.enabled("id:approval-stop"), shown]).toEqual([now, can, can, failure]);
      if (shown === null) read.delete(now);
      else read.set(now, shown);
      seen.saw("back on a request whose answer is on its way", !enabled && online && card === null && waits(now));
      seen.saw("one free while the other session's waits", enabled && open_.some((i) => owner(calls[i]) !== now[0]));
      seen.saw("a refusal lands in the other session", shown !== null && away.has(shown));
      seen.saw("two failures at once", shown !== null && read.size > 1);
    }
  });
  seen.all();
}, 120_000);
