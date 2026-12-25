import { cleanup, computed, effect, platform, signal, Text, untracked, View } from "nsh";
import type { Asked } from "../protocol/Asked";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Turns } from "../protocol/Turns";
import { hairline } from "../settings/controls";
import { tactile } from "../ui/motion";
import { radius, space, type } from "../ui/tokens";
import { clock } from "./Parts";

/** Marks show from this many messages on. */
const MIN = 6;
/** The farthest and nearest marks stand apart, and the tallest they get together. */
const GAP = 7;
const DENSE = 4;
const TALL = 320;
/** The strip the marks sit in, within the column's side padding. */
const STRIP = 22;
const CARD = 260;
/** A conversation smaller than this has no room for the marks and their card. */
const ROOM = { width: 480, height: 200 };

/** The thread's user messages: Core's list, read page by page on opening, then those that arrive; read on from the last one after a gap and, when it failed, on reconnecting. Empty until Core has given them all, and with a Core that cannot. */
export function createTurns(deps: { events: () => readonly ThreadEvent[]; online: () => boolean; read: (after: number) => Promise<Turns> }): () => readonly Asked[] {
  const turns = signal<readonly Asked[]>([]);
  /** The last event looked at; null until Core's list is read. */
  let seen: number | null = null;
  let [reading, failed, gone] = [false, false, false];
  /** Counts the times Core went away; a read it cut off did not fail. */
  let outages = 0;
  cleanup(() => (gone = true));
  const read = async () => {
    reading = true;
    const before = outages;
    try {
      const found: Asked[] = [];
      let upto = Math.max(seen ?? 0, deps.events().at(-1)?.seq ?? 0);
      for (let after = turns().at(-1)?.seq ?? 0, more = true; more; ) {
        const page = await deps.read(after);
        if (gone) return;
        found.push(...page.turns);
        after = page.turns.at(-1)?.seq ?? after;
        more = page.more && page.turns.length > 0;
        upto = Math.max(upto, after);
      }
      seen = upto;
      if (found.length) turns.set([...turns(), ...found]);
      failed = false;
    } catch (e) {
      failed = deps.online() && outages === before;
      console.warn(`flow: the list of the thread's messages was not read; tried again on reconnecting: ${e}`);
    } finally {
      reading = false;
    }
    if (!gone && !failed) follow();
  };
  /** Takes in the events after the last one looked at. */
  const follow = () => {
    const events = deps.events();
    const last = events.at(-1)?.seq ?? 0;
    if (reading || failed || !deps.online() || !last || (seen !== null && last <= seen)) return;
    if (seen === null || events[0].seq > seen + 1) return void read();
    const fresh: Asked[] = [];
    for (let i = events.length - 1; i >= 0 && events[i].seq > seen; i--) {
      const e = events[i];
      if (e.type === "user") fresh.unshift({ seq: e.seq, at: e.at, text: line(e.text) || (e.files?.[0]?.name ?? "") });
    }
    seen = last;
    if (fresh.length) turns.set([...turns(), ...fresh]);
  };
  effect(() => {
    deps.events();
    if (!deps.online()) [failed, outages] = [false, outages + 1];
    untracked(follow);
  });
  return turns;
}

/** The first line with text, as Core cuts it. */
const line = (text: string) => [...(text.split("\n").find((l) => l.trim()) ?? "").trim()].slice(0, 120).join("");

/** Where the marks of `count` messages stand from the first one's place: `at` maps a message to its place, `near` a place back to a message; past the tallest strip there are fewer marks than messages. */
export function spread(count: number, room: number) {
  const height = Math.min((count - 1) * GAP, TALL, room);
  const step = height / Math.max(1, count - 1);
  const drawn = Math.min(count, Math.floor(height / DENSE) + 1);
  return {
    height,
    marks: Array.from({ length: drawn }, (_, i) => (i * height) / Math.max(1, drawn - 1)),
    at: (i: number) => i * step,
    near: (y: number) => Math.max(0, Math.min(count - 1, Math.round(y / (step || 1)))),
  };
}

/** The message being read at `seq`: the last one at or before it. */
export function indexAt(turns: readonly Asked[], seq: number): number {
  let [low, high] = [0, turns.length];
  while (low < high) {
    const mid = (low + high) >> 1;
    if (turns[mid].seq <= seq) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}

/** A mark for each of the user's messages at the conversation's right edge, on the desktop: the one being read stands out, pointing shows its first line, pressing goes there. */
export function Timeline(props: { turns: () => readonly Asked[]; /** The seq of the first row in view. */ at: () => number; onJump: (seq: number) => void }) {
  if (!platform.desktop) return null;
  const size = signal({ width: 0, height: 0 });
  const shown = () => props.turns().length >= MIN && size().width >= ROOM.width && size().height >= ROOM.height;
  const layout = computed(() => spread(props.turns().length, size().height - space(16)));
  const now = computed(() => indexAt(props.turns(), props.at()));
  const pointed = signal<number | null>(null);
  const top = () => (size().height - layout().height) / 2;
  const Mark = (mark: { id?: string; at: () => number; look: () => "plain" | "now" | "pointed" }) => (
    <View
      testID={mark.id}
      class={mark.look() === "plain" ? "bg-muted-foreground" : "bg-foreground"}
      style={{
        position: "absolute",
        right: space(1),
        top: space(1) + mark.at() - 1,
        height: 2,
        borderRadius: 1,
        width: { plain: 8, now: 14, pointed: 18 }[mark.look()],
        opacity: { plain: 0.4, now: 0.8, pointed: 1 }[mark.look()],
        ...tactile("width, opacity"),
      }}
    />
  );
  return (
    <View
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "box-none" }}
      onLayout={(e) => size.set({ width: e.bounds.size.width, height: e.bounds.size.height })}
    >
      {shown() ? (
        <View
          testID="timeline"
          // The same messages are in the conversation itself, where the keyboard and screen readers reach them.
          accessibilityElementsHidden
          onMouseMove={(e) => pointed.set(layout().near(e.position.y - space(1)))}
          onMouseLeave={() => pointed.set(null)}
          onPress={(e) => props.onJump(props.turns()[pointed() ?? layout().near(e.position.y - space(1))].seq)}
          style={{ position: "absolute", right: 0, top: top() - space(1), width: STRIP, height: layout().height + space(2), cursor: "pointer" }}
        >
          {layout().marks.map((y) => (
            <Mark at={() => y} look={() => "plain"} />
          ))}
          <Mark id={`timeline-now:${now()}`} at={() => layout().at(now())} look={() => "now"} />
          {pointed() === null ? null : <Mark at={() => layout().at(pointed()!)} look={() => "pointed"} />}
        </View>
      ) : null}
      {shown() && pointed() !== null && props.turns()[pointed()!] ? (
        <View
          testID="timeline-card"
          class="bg-card"
          style={{
            position: "absolute",
            right: STRIP + space(1),
            top: Math.max(space(1), Math.min(size().height - space(17), top() + layout().at(pointed()!) - space(8))),
            width: CARD,
            gap: space(1),
            padding: space(2),
            borderWidth: 1,
            borderColor: hairline(),
            borderRadius: radius.control,
            pointerEvents: "none",
          }}
        >
          <Text class="text-foreground" style={{ numberOfLines: 2, fontSize: type.small.size, lineHeight: type.small.line }}>
            {props.turns()[pointed()!].text}
          </Text>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
            {clock(props.turns()[pointed()!].at)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
