import { effect, signal } from "nsh";
import { expect, test } from "nsh/test";
import { createComposerState } from "../composer/state";
import { Core } from "../net/core";
import { FakeCore, session, until, type FakeLink } from "../net/core.fake";
import { FollowupStore } from "../panel/followup";
import { forAll } from "../prop";
import { tally } from "../tally";
import { dropGone } from "./gone";

const IDS = ["a", "b", "c", "d"];
const tick = () => new Promise<void>((done) => setTimeout(done, 0));

test("I82 property: over reconnects, sessions Core cannot open for a while, deletions seen or missed and app restarts, a session's draft and follow-up go only once it is deleted, never while Core's hello names it as unreadable, leaves some unnamed, or before its list is in", async () => {
  const seen = tally("a draft of one named unreadable", "a draft while some go unnamed", "a draft of one deleted while some go unnamed", "a draft before the list is in", "a deletion seen", "a deletion missed", "an unreadable one deleted", "the app restarted", "a follow-up kept", "a follow-up gone");
  await forAll(60, async (rng, log) => {
    const disk = new Map<string, string>();
    const store = { getItem: async (k: string) => disk.get(k) ?? null, setItem: async (k: string, v: string) => void disk.set(k, v), removeItem: async (k: string) => void disk.delete(k), keys: async () => [...disk.keys()] };
    /** The sessions that exist, each with whether this run of Core could open it. */
    const real = new Map(IDS.map((id) => [id, true]));
    /** How many unreadable sessions a hello names at most, and whether the last one named them all. */
    let cap = 9;
    let whole = true;
    const fake = new FakeCore();
    fake.holdList = true;
    const same = (what: string, got: unknown, want: unknown) => expect([log.join(), what, got]).toEqual([log.join(), what, want]);

    const start = () => {
      const composer = createComposerState({ store, machine: () => "m" });
      const followups = new FollowupStore();
      const core = new Core(
        async () => {
          const link = (await fake.dial()) as FakeLink;
          const skipped = [...real].filter(([, opens]) => !opens).map(([id]) => ({ id, reason: "bad json" }));
          const more = Math.max(0, skipped.length - cap);
          whole = more === 0;
          link.queue[0] = JSON.stringify({ type: "hello", version: 4, ...(skipped.length ? { skipped: skipped.slice(0, cap) } : {}), ...(more ? { skipped_more: more } : {}) });
          return link;
        },
        tick,
      );
      const running = signal(true);
      effect(() => {
        if (running()) dropGone("m", core, followups, composer);
      });
      const stop = () => running.set(false);
      void core.run();
      return { composer, followups, core, stop };
    };
    let app = start();
    /** What has a draft, and what has a follow-up in this run of the app. */
    const drafts = new Set<string>();
    const asked = new Set<string>();
    const check = async (when: string) => {
      await app.composer.flushAll();
      same(`drafts ${when}`, [...disk.keys()].sort(), [...drafts].map((id) => `draft:m:${id}`).sort());
      same(`follow-ups ${when}`, IDS.filter((id) => app.followups.draft(`m:${id}`) !== ""), IDS.filter((id) => asked.has(id)));
    };
    const stored = (id: string) => disk.has(`draft:m:${id}`);
    const question = (id: string) => app.followups.draft(`m:${id}`) !== "";
    /** The list lands after the hello, and until then nothing goes. */
    const list = async () => {
      await until(() => fake.listed.length > 0 && app.core.state() === "open");
      for (let i = 0; i < 3; i++) await tick();
      await check("before the list");
      const early = IDS.filter(stored);
      seen.saw("a draft before the list is in", !app.core.listed() && early.length);
      const { link, id } = fake.listed.pop()!;
      fake.listed = [];
      link.push({ type: "reply", id, reply: { method: "sessions.list", result: { sessions: [...real].filter(([, opens]) => opens).map(([s]) => session(s, s)), more: false } } });
      await until(() => app.core.listed());
      for (let i = 0; i < 3; i++) await tick();
      if (whole) for (const kept of [drafts, asked]) for (const s of [...kept]) if (!real.has(s)) kept.delete(s);
      await check("after the list");
      const opened = new Set(app.core.sessions().map((s) => s.id));
      const named = new Set(app.core.skipped().map((s) => s.id));
      const untold = app.core.skippedMore() > 0 ? IDS.filter((id) => !opened.has(id) && !named.has(id)) : [];
      seen.saw("a draft of one named unreadable", app.core.present() && [...named].some(stored));
      seen.saw("a draft while some go unnamed", untold.some((id) => stored(id) && real.has(id)));
      seen.saw("a draft of one deleted while some go unnamed", untold.some((id) => stored(id) && !real.has(id)));
      seen.saw("a follow-up kept", [...named, ...untold].some(question));
      seen.saw("a deletion missed", early.some((id) => !stored(id)));
      seen.saw("the app restarted", IDS.some((id) => stored(id) && app.composer.draft(`m:${id}`) === ""));
    };
    const cut = () => {
      fake.cut(0);
      fake.listed = [];
    };

    await list();
    for (let step = 0; step < 12; step++) {
      const op = rng.pick(["type", "type", "ask", "reconnect", "restart core", "restart core", "restart app", "delete", "delete unseen"]);
      const id = rng.pick(IDS);
      if (op === "type" || op === "ask") {
        if (!real.has(id)) continue;
        log.push(`${op} ${id}`);
        if (op === "type") app.composer.setDraft(`m:${id}`, `text ${step}`);
        else app.followups.setDraft(`m:${id}`, `question ${step}`);
        (op === "type" ? drafts : asked).add(id);
      } else if (op === "delete") {
        if (!real.has(id)) continue;
        const [drafted, asking, shut] = [stored(id), question(id), app.core.skipped().some((s) => s.id === id)];
        real.delete(id);
        log.push(`delete ${id}`);
        for (const link of fake.links) link.push({ type: "session", id, session: null });
        if (whole) for (const kept of [drafts, asked]) kept.delete(id);
        for (let i = 0; i < 5; i++) await tick();
        await check("after a deletion");
        seen.saw("an unreadable one deleted", shut && drafted && !stored(id));
        seen.saw("a deletion seen", drafted && !stored(id));
        seen.saw("a follow-up gone", asking && !question(id));
      } else {
        if (op === "delete unseen") real.delete(id);
        if (op === "restart core") {
          cap = rng.pick([1, 2, 9]);
          for (const s of [...real.keys()]) real.set(s, rng.bool());
        }
        log.push(op === "delete unseen" ? `${op} ${id}` : op === "restart core" ? `${op} without ${[...real].filter(([, opens]) => !opens).map(([s]) => s)}, naming ${cap}` : op);
        if (op === "restart app") {
          await app.composer.flushAll();
          app.stop();
          app.core.close();
          cut();
          asked.clear();
          app = start();
        } else cut();
        await list();
      }
      await check("at rest");
    }
    app.stop();
    app.core.close();
  });
  seen.all();
});
