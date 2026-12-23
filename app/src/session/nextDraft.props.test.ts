import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Chip } from "../composer/Attachments";
import { createComposerState } from "../composer/state";
import { forAll } from "../prop";
import { newDraft, nextDraft } from "./draft";

const IDS = ["a", "b"] as const;
type Id = (typeof IDS)[number];
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

test("I82 property: over machine switches, typing, clearing, attaching, New and sends, the next draft takes over images and skills exactly when it is on the same machine, the text is not stored on the other and the draft is not being sent, and shows its own machine's stored text", async () => {
  await forAll(500, async (rng, log) => {
    const disk = new Map<string, string>();
    const stored = new Map<Id, string>();
    for (const id of IDS) if (rng.int(0, 3) === 0) (disk.set(`draft:${id}:new`, `old ${id}`), stored.set(id, `old ${id}`));
    const store = { getItem: async (k: string) => disk.get(k) ?? null, setItem: async (k: string, v: string) => void disk.set(k, v), removeItem: async (k: string) => void disk.delete(k), keys: async () => [...disk.keys()] };
    const machines = signal(IDS.map((id) => ({ machine: { id, name: id, online: true }, sessions: [] })));
    const draft = newDraft(machines as never, () => true);
    const state = createComposerState({ store, machine: () => draft.machine()?.id ?? null });
    await settle();
    const key = () => `new:${draft.current().rev}`;
    let machine: Id = "a";
    let text = "";
    let chips: string[] = [];
    /** Where this draft's text is stored, and how often each machine's stored text was written. */
    let home: Id | null = null;
    const writes = { a: 0, b: 0 };
    let made = 0;
    type Send = { key: string; tok: number; gen: number; ids: string[]; held: { at: Id; n: number } | null };
    let send: Send | null = null;
    const put = (id: Id, value: string) => {
      writes[id]++;
      if (value) stored.set(id, value);
      else stored.delete(id);
    };
    const type = (value: string) => {
      if (home && home !== machine && stored.get(home) === text) put(home, "");
      put(machine, value);
      home = value ? machine : null;
      text = value;
      state.setDraft(key(), value);
    };
    /** The composer puts back what is stored for a draft without a text, unless a send holds it. */
    const restore = () => {
      if (!text && stored.has(machine) && send?.held?.at !== machine) [text, home] = [stored.get(machine)!, machine];
      state.restore(key());
    };
    const renew = (place: Id | null, keep: boolean) => {
      const next = place ?? "a";
      const elsewhere = home !== null && home !== next && stored.get(home) === text;
      const stay = keep && next === machine && !elsewhere && send?.key !== key();
      nextDraft(draft, state, place && { machine: place, dir: `/${place}` }, keep);
      [machine, text, home] = [next, "", null];
      if (!stay) chips = [];
    };
    restore();
    for (let step = 0; step < 25; step++) {
      const op = rng.pick(["choose", "choose", "type", "clear", "clear", "attach", "attach", "new", "new", "new at", "send", "reply", "reply"] as const);
      const sending = send?.key === key();
      if (op === "choose") {
        machine = rng.pick(IDS);
        log.push(`choose ${machine}`);
        draft.choose(machine);
      } else if (op === "type" && !sending) {
        log.push("type");
        type(`${text}${rng.pick(["x", "y"])}`);
      } else if (op === "clear" && !sending && text) {
        log.push("clear");
        type("");
      } else if (op === "attach" && !sending) {
        const name = `${rng.pick(["shot", "skill"])}${++made}`;
        log.push(`attach ${name} on ${machine}`);
        chips = [...chips, name];
        const chip: Chip = name.startsWith("shot") ? { id: name, name, attach: { kind: "image", mime: "image/png", name, data: "AAAA" } } : { id: name, name, attach: { kind: "skill", name } };
        state.setChips(key(), [...state.chips(key()), chip]);
      } else if (op === "new" || op === "new at") {
        const place = op === "new" ? null : rng.pick(IDS);
        log.push(`${op} ${place ?? ""}`);
        renew(place, true);
      } else if (op === "send" && !send && text) {
        log.push("send");
        const at = home !== null && stored.get(home) === text ? home : null;
        send = { key: key(), gen: state.draftGen(key()), ids: chips, tok: state.beginSending(key()), held: at && { at, n: writes[at] } };
      } else if (op === "reply" && send) {
        const s: Send = send;
        const outcome = rng.pick(["created", "moved", "refused"] as const);
        log.push(outcome);
        const here = s.key === key();
        if (outcome !== "refused") {
          state.dropSent(s.key);
          if (s.held && writes[s.held.at] === s.held.n) {
            put(s.held.at, "");
            if (home === s.held.at) home = null;
          }
        }
        if (outcome === "created") {
          if (here) renew(null, false);
          state.clearDraftIf(s.key, s.gen);
          state.setChips(s.key, state.chips(s.key).filter((c) => !s.ids.includes(c.id)));
        }
        send = null;
        state.endSending(s.key, s.tok);
      } else continue;
      restore();
      await settle();
      expect([draft.machine()?.id, state.draft(key()), state.chips(key()).map((c) => c.name)]).toEqual([machine, text, chips]);
    }
  });
});
