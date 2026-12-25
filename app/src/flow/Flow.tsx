import { type Bounds, cleanup, computed, effect, Overlay, platform, reduceMotion, signal, Text, token, untracked, View, windowSize, type ListRef, type ViewRef } from "nsh";
import type { TextViewRef, TextViewSelectionEvent } from "nsh/base";
import { t } from "nsh/i18n";
import { Failed, type Head, NO_HEAD } from "../net/core";
import { parseUnifiedDiff, toFilesError } from "../panel/files";
import type { Status } from "../protocol/Status";
import type { Turns } from "../protocol/Turns";
import { ActionKey } from "../settings/controls";
import { List, TextView } from "../ui/kit";
import { CallsBlock, PART_GAP, ROW_HEIGHT, ToolBlock, Toggles, type BlockOf } from "./Calls";
import { Arrivals, entry } from "./Entry";
import { Jump } from "./Jump";
import { type Call, type Calls, failures, flat, type Line, Lines, seqAt, timeOf, under as subs, type Worked } from "./lines";
import { AnswerActions, MessageActions, NOTE_GAP, reach, type MessageActionsProps } from "./MessageActions";
import { BLOCK_GAP, ChangesCard, clock, ConsultBlock, NoteRow, PlanCard, RetryWait, StuckFooter, ThoughtBlock, Working, WorkedRow, type Changed } from "./Parts";
import { createTurns, Timeline } from "./Timeline";
import { chatColumn } from "../ui/chatWidth";
import { duration, EASE } from "../ui/motion";
import { columnPadX, markdown, space, type } from "../ui/tokens";
import { BlockCache, recap, RowCache, startSeq, stuckReason, trimAt, type Block, type Changes, type Row } from "./model";
import type { ThreadEvent } from "../protocol/ThreadEvent";

export { Panel } from "./Calls";

export type FlowProps = {
  events: () => readonly ThreadEvent[];
  /** The session's status on its main thread; null on a Worker thread, which never shows Continue. */
  status: () => Status | null;
  onOpen: (role: string) => void;
  /** Core is connected; actions that ask Core (Continue, consult rows, older pages) wait for it, and nothing shows as running. */
  online: () => boolean;
  /** Optional stricter gate for the stuck Continue button (e.g. disabled while `session.config` is in flight); defaults to `online`. */
  canContinue?: () => boolean;
  onContinue: () => void;
  /** Reads the page before the first event, resolving when the read ends whatever its result; `ready` runs once it arrives, before it lands. */
  onOlder: (ready: () => Promise<void>) => Promise<void>;
  /** The thread has events before the first one held. */
  more: () => boolean;
  /** What is known of the events before the first one held; read when `events` changes. */
  head?: () => Head;
  /** Drops the events before this seq, which `onOlder` reads back; absent where every event stays. */
  onTrim?: (seq: number) => void;
  /** Where the flow tells whether it stands at the thread's end, while it shows. */
  readers?: Set<() => boolean>;
  /** Reads a numbered turn's file changes as a unified diff; absent where turns have no changes card. */
  turnDiff?: (turn: number) => Promise<string>;
  /** Puts words selected in the agent's text in the composer as a quote; absent on Worker threads. */
  onQuote?: (text: string) => void;
  /** Puts a user message's text in the composer; absent on Worker threads. */
  onEdit?: (text: string) => void;
  /** Restores the session's files to before a turn; shown while `checkpoints` holds. */
  onRewind?: (turn: number) => Promise<void>;
  /** The session's folder is a git work tree, so its turns have checkpoints. */
  checkpoints?: () => boolean;
  /** The turn Core says the files are rewound to before, undoable. */
  rewound?: () => number | null;
  /** The rewind to `rewound` failed part way; the turn can be rewound again. */
  partly?: () => boolean;
  /** Undoes the last rewind. */
  onUndo?: () => Promise<void>;
  /** Unix milliseconds of the next try while the session waits out a retry delay or a usage limit; shown under the live retry divider. */
  retryAt?: () => number | null;
  /** That wait is for a usage limit; a Core from before it was told never says so. */
  limitWait?: () => boolean | undefined;
  /** Reads the thread's user messages after a seq; the desktop shows a mark for each at the right edge. */
  readTurns?: (after: number) => Promise<Turns>;
  /** Brings an event into `events`, starting them there when it is not held; false when it could not, and null calls off one on its way. */
  onJump?: (seq: number | null) => Promise<boolean>;
  /** The events held end before the thread does, and the rest is still to be read. */
  behind?: () => boolean;
  /** Optional handle to the underlying virtual list (used by Omarchy FPS benchmarks). */
  listRef?: (ref: ListRef | undefined) => void;
};

/** Agent text at the app's body and title sizes instead of the text view's own; its code at the small size on the desktop. */
const TEXT = {
  ...markdown,
  root: { fontSize: type.body.size, fontWeight: type.body.weight, lineHeight: type.body.line },
  heading: { fontSize: type.title.size, fontWeight: type.title.weight, lineHeight: type.title.line },
  ...(platform.desktop ? { code: { ...markdown.code, fontSize: type.small.size }, codeBlockCode: { fontSize: type.small.size, lineHeight: type.small.line } } : {}),
} as const;
const PAD_Y = platform.desktop ? space(4) : space(6);
/** Rows kept above the viewport, how many more there must be to drop any, the screens of lines kept there too, and the number of blocks from which rows are dropped. */
const KEEP = 200;
const SPARE = 100;
const SCREENS = 3;
const ROOM = 600;
/** A list scrolled up less than this still follows its end. */
const FOLLOW = space(10);
/** Each block sits in the column's centered width, which the input card shares. */

/** A row that chunks from an older page can join into. */
type Joined = Extract<Block, { type: "text" | "thought" }>;
const span = (b: Joined): [number, number] => (b.type === "text" ? [b.from, b.to] : [b.first, b.last]);
/** The steps between replies, which sit closer together. */
const isStep = (type: Line["type"]) => type === "tool" || type === "calls" || type === "thought" || type === "consult";

function UserBlock(props: { block: BlockOf<"user">; actions: Omit<MessageActionsProps, "id" | "text" | "turn" | "hovered"> }) {
  const hovered = signal(false);
  return (
    <View onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)} style={{ alignSelf: "flex-end", maxWidth: "80%", alignItems: "flex-end", gap: NOTE_GAP, ...reach }}>
      <View class="bg-muted" selectable style={{ paddingHorizontal: platform.desktop ? space(3) : space(4), paddingVertical: platform.desktop ? space(2) : space(3), borderRadius: space(1) }}>
        <Text class="text-foreground" style={{ fontFamily: token("font-sans"), fontSize: type.body.size, fontWeight: type.bodyStrong.weight, lineHeight: type.body.line }}>
          {props.block().text}
        </Text>
      </View>
      <MessageActions
        id={props.block().key}
        text={() => props.block().text}
        turn={() => (props.block().joined ? null : props.block().turn)}
        hovered={hovered}
        {...props.actions}
      />
    </View>
  );
}

/** A form of the agent's that ended: its questions with what was answered, or that it was passed over. */
function AskedRow(props: { block: BlockOf<"asked"> }) {
  const done = () => props.block().ended === "answered";
  return <NoteRow testID={props.block().key} glyph={done() ? "check" : "close"} title={t(done() ? "composer.question.answered" : "composer.question.skipped")} detail={recap(props.block()) || null} />;
}

/** Words selected in the agent's text, and the box around them in it. */
type Chosen = { text: string; bounds: Bounds };

/** The key under selected words that quotes them, over the rows below, which it goes along with. */
function Quote(props: { id: string; at: Chosen; onPress: () => void; onClose: () => void }) {
  const box = signal<ViewRef | null>(null);
  const { origin, size } = props.at.bounds;
  return (
    <>
      <View ref={(r) => box.set(r)} style={{ position: "absolute", left: origin.x, top: origin.y, width: size.width, height: size.height, pointerEvents: "none" }} />
      {box() ? (
        <Overlay anchor={box()} placement="bottom" align="start" offset={space(1)} margin={space(2)} onCancel={props.onClose}>
          <ActionKey testID={`quote:${props.id}`} label={t("flow.quote")} variant="subtle" onPress={props.onPress} />
        </Overlay>
      ) : null}
    </>
  );
}

/** The agent's text; the answer that closes a finished turn can be copied and tells when it ended. */
function TextBlock(props: { block: BlockOf<"text">; streaming: () => boolean; ended: () => number | null; onQuote?: (text: string) => void }) {
  const hovered = signal(false);
  const chosen = signal<Chosen | null>(null);
  let shown: TextViewRef | undefined;
  let leaving: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(leaving));
  const select = ({ text, bounds, dragging }: TextViewSelectionEvent) => {
    clearTimeout(leaving);
    // Pressing the key may clear the selection first, so the key outlives it by a moment.
    if (!text.trim() || !bounds) leaving = setTimeout(() => chosen.set(null), 200);
    else chosen.set(dragging ? null : { text, bounds });
  };
  const quote = (text: string) => {
    chosen.set(null);
    shown?.node.clearSelection();
    props.onQuote!(text);
  };
  return (
    <View onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)} style={{ gap: NOTE_GAP, ...(props.ended() === null ? null : reach) }}>
      <TextView ref={(r) => (shown = r)} testID={`text:${props.block().key}`} markdown={props.block().text} options={{ streaming: props.streaming() }} selectable onSelectionChange={props.onQuote && select} styles={TEXT} />
      {props.ended() === null ? null : <AnswerActions id={props.block().key} text={() => props.block().text} at={() => clock(props.ended()!)} hovered={hovered} />}
      {chosen() ? <Quote id={props.block().key} at={chosen()!} onPress={() => quote(chosen()!.text)} onClose={() => chosen.set(null)} /> : null}
    </View>
  );
}

/** The selected thread's events in a virtual list, only its tool calls folded (A109), that opens at the end, reads older pages near the top, and ends with what runs now, or the stuck reason and Continue. */
export function Flow(props: FlowProps) {
  const toggles = new Toggles();
  const cache = new BlockCache();
  const arrivals = new Arrivals();
  const folds = new Lines();
  /** The last row has been laid out, so the list has opened at its end; before that it passes its start on the way there and reports approaching it, so reads wait for it. */
  let laid = false;
  /** The list stands within the reach it follows its end from, as of its last scroll; so does one still opening there. */
  let following = true;
  /** The message a jump went to, where the list stays while the rest is read on, even when that is all it holds; until it is scrolled on to its end or its latest is asked for. */
  const pinned = signal<number | null>(null);
  const atEnd = () => !laid || (following && pinned() === null);
  let from: readonly Block[] = [];
  const laidRows = new RowCache();
  const all = computed(() => {
    const events = props.events();
    const head = props.head?.();
    const list = cache.update(events, head);
    arrivals.note(events, list, untracked(atEnd));
    from = list;
    return laidRows.update(list, cache.grown, head ?? NO_HEAD);
  });
  const cards = computed(() => (all(), laidRows.cards));
  /** Each finished turn's changes as read, by row key; a row without an entry is not read yet. */
  const diffs = signal<ReadonlyMap<string, Changed>>(new Map());
  /** Changes rows whose read landed and that have not been drawn since, so they fade in once. */
  const landed = new Set<string>();
  const openFiles = signal<ReadonlySet<string>>(new Set());
  /** A changes row once its read found files or failed; when stuck, not the error the footer shows. */
  let shown: { read: ReadonlyMap<string, Changed>; hidden: number | undefined; list: readonly Row[]; out: Row[]; left: number[] } | null = null;
  let shownDelta: { from: readonly Row[]; same: number } | undefined;
  const rows = computed(() => {
    const read = diffs();
    const hidden = props.status() === "stuck" ? stuckReason(props.events())?.seq : undefined;
    const list = all();
    const { from, same: held } = laidRows.delta;
    const same = shown && shown.read === read && shown.hidden === hidden && shown.list === from ? held : 0;
    const left = shown?.left.filter((i) => i < same) ?? [];
    const out = shown?.out.slice(0, same - left.length) ?? [];
    shownDelta = { from: shown?.out ?? [], same: out.length };
    for (let i = same; i < list.length; i++) {
      const r = list[i];
      const c = r.type === "changes" ? read.get(r.key) : undefined;
      if (r.type === "changes" ? !!c && ("error" in c || c.files.length > 0) : !(r.type === "error" && r.last === hidden)) out.push(r);
      else left.push(i);
    }
    shown = { read, hidden, list, out, left };
    return out;
  });
  /** The thread runs: the session's status on the main thread; on a Worker thread its latest status event, or running when none is loaded, since a Worker turn's end status is always on the newest page. */
  const running = computed(() => {
    all();
    return (props.status() ?? cache.status ?? "running") === "running";
  });
  /** The rows shown, with calls in a row folded and each finished turn's time. */
  const laidOut = computed(() => {
    return folds.lay(rows(), { events: props.events(), running: running(), turn: props.head?.().turn, ...toggles.asked() }, shownDelta);
  });
  const items = computed(() => laidOut().lines);
  const answers = computed(() => laidOut().answers);
  const under = computed(() => laidOut().under);
  const inside = computed(() => laidOut().inside);
  /** The rows right below one with actions, which holds the space between them. */
  const below = computed(() => laidOut().below);
  const last = computed(() => items()[items().length - 1]?.key);
  const active = computed(() => props.online() && running());
  /** Where the latest turn starts. */
  const latest = computed(() => laidOut().latest);
  /** Row `k` is in the turn that runs now. */
  const inLive = (k: number) => active() && k >= latest();
  /** Turns Core said have no checkpoint to rewind to. */
  const lacking = signal<ReadonlySet<number>>(new Set());
  /** The rewound turn's first message carries the note and the undo. */
  const rewoundKey = computed(() => {
    const turn = props.rewound?.() ?? null;
    return turn === null ? null : (all().find((r) => r.type === "user" && !r.joined && r.turn === turn)?.key ?? null);
  });
  const rewindable = (turn: number | null) => turn !== null && props.checkpoints?.() === true && !lacking().has(turn) && (props.rewound?.() !== turn || props.partly?.() === true);
  const rewind = async (turn: number) => {
    try {
      await props.onRewind!(turn);
    } catch (err) {
      if (err instanceof Failed && err.failure.kind === "no_checkpoint") lacking.set(new Set(lacking()).add(turn));
      throw err;
    }
  };
  /** The desktop shows actions under this line, in the space before the next. */
  const acts = (line: Line | undefined) => platform.desktop && line !== undefined && (line.type === "user" || answers().has(line.key));
  /** The read queued or done for each changes row, by its key; one skipped while Core is away leaves the map, as does one whose turn is dropped, so a read queued for it before finds another in its place. */
  const asked = new Map<string, symbol>();
  /** Rows whose checkpoint was missing while the thread ran, read once more when it is idle and every checkpoint exists. */
  const later = new Set<string>();
  /** Rows whose read failed without a reply that stays (files, no git, too large), read again on reconnecting. */
  const failed = new Set<string>();
  /** Bumped when a read is deferred, so a thread that went idle while it was on the way queues it again. */
  const again = signal(0);
  let reads = Promise.resolve();
  let gone = false;
  cleanup(() => (gone = true));
  /** Reads a turn's changes; a directory without git, or a turn without a checkpoint once the thread is idle, has none to show; other failures show on the card with Core's words. */
  const readChanges = async (row: Changes, id: symbol, read: (turn: number) => Promise<string>) => {
    if (gone || asked.get(row.key) !== id) return;
    if (!props.online()) return void asked.delete(row.key);
    const idle = !running();
    let got: Changed;
    try {
      got = { files: parseUnifiedDiff(await read(row.turn)) };
    } catch (err) {
      if (gone || asked.get(row.key) !== id) return;
      const kind = err instanceof Failed ? err.failure.kind : null;
      if (kind === "no_checkpoint" && !idle) {
        console.info(`flow: turn ${row.turn} has no next checkpoint yet; read again when the thread is idle`);
        later.add(row.key);
        asked.delete(row.key);
        return void again.set(again() + 1);
      }
      if (kind === "no_git" || kind === "no_checkpoint") {
        console.info(`flow: turn ${row.turn} has no changes to show: ${kind}`);
        got = null;
      } else {
        console.error(`flow: reading the changes of turn ${row.turn} failed: ${err}`);
        if (kind !== "too_large") failed.add(row.key);
        got = { error: { key: toFilesError(err, "diff").key, raw: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (gone || asked.get(row.key) !== id) return;
    landed.add(row.key);
    diffs.set(new Map(diffs()).set(row.key, got));
  };
  let connected = props.online();
  /** Reads each turn's changes once it ended (the thread is idle, or a later turn shows agent output), one at a time, while Core is connected; failed reads go again on reconnecting. */
  effect(() => {
    const read = props.turnDiff;
    const list = cards();
    const online = props.online();
    again();
    if (online && !connected) {
      for (const key of failed) asked.delete(key);
      failed.clear();
    }
    connected = online;
    if (!read || !online) return;
    const idle = !running();
    for (const r of list) {
      if (asked.has(r.key) || !(idle || (r.settled && !later.has(r.key)))) continue;
      later.delete(r.key);
      const id = Symbol(r.key);
      asked.set(r.key, id);
      reads = reads.then(() => readChanges(r, id, read));
    }
  });
  let list: ListRef | undefined;
  let reading = false;
  /** Where the list stands is to be looked at: it was scrolled, what is above it changed, or Core is back; kept while a read is on its way. */
  let look = false;
  /** A read Flow starts itself waits for a row that has a cell but no layout yet; the next row laid out asks again. */
  let unsettled = false;
  /** The viewport starts less than one viewport below the thread's top; rows above it without a cell are taken as low as rows get. */
  const near = async () => {
    const at = await list?.measureScrollPosition();
    const box = await list?.measure();
    if (!at || !box) return null;
    const tall = box.bounds.size.height;
    let above = at.offset;
    const over = items().slice(0, at.index);
    while (over.length && above < tall) above += ((await height(over.pop()!.key)) ?? ROW_HEIGHT) + PART_GAP;
    return above < tall ? `${above} above a ${tall} viewport` : null;
  };
  /** Every row is laid out and together they are shorter than the viewport, so the list cannot scroll and never approaches its start; the list's position plays no part, since on opening it passes the top on its way to the end. */
  const short = async () => {
    const box = await list?.measure();
    if (!box) return null;
    let sum = 0;
    for (const row of items()) {
      const cell = cells.find((c) => c.key() === row.key);
      if (!cell) return null;
      const h = cell.laid ? (await cell.ref?.measure())?.bounds.size.height : undefined;
      if (h === undefined) {
        unsettled = true;
        console.info(`flow: row ${row.key} is not laid out yet; the content is measured again when it is`);
        return null;
      }
      sum += h;
      if (sum >= box.bounds.size.height) return null;
    }
    return `all ${items().length} rows take ${sum} of a ${box.bounds.size.height} viewport`;
  };
  const cells: { ref?: ViewRef; key: () => string; laid: boolean }[] = [];
  /** A row's height as laid out now; null when no cell shows it. */
  const height = async (key: string) => {
    const cell = cells.find((c) => c.key() === key);
    return (await cell?.ref?.measure())?.bounds.size.height ?? null;
  };
  /** The reader scrolled away from the end, and events came since. */
  const away = signal(false);
  const newest = () => props.events().at(-1)?.seq ?? 0;
  const left = signal(0);
  const news = computed(() => away() && newest() > left());
  const scrolled = () => {
    const now = !atEnd();
    if (now && !away()) left.set(newest());
    away.set(now);
  };
  /** The first event in view. */
  const top = signal(0);
  let stands = 0;
  const stand = async () => {
    if (!props.readTurns) return;
    const n = ++stands;
    const at = await list?.measureScrollPosition();
    if (gone || !at || n !== stands) return;
    const seq = seqAt(items(), at.index);
    if (seq === null) return;
    top.set(seq);
    if (pinned() === null || !following || top() <= pinned()!) return;
    pinned.set(null);
    scrolled();
  };
  /** The last row's end is in view. */
  const ended = async () => {
    const cell = cells.find((c) => c.key() === last());
    const [row, box] = await Promise.all([cell?.ref?.measure(), list?.measure()]);
    return !!row && !!box && row.pagePosition.y + row.bounds.size.height <= box.pagePosition.y + box.bounds.size.height + FOLLOW;
  };
  /** Puts the user's message `seq` at the top; false when no row shows it. */
  const go = async (seq: number) => {
    const index = items().findIndex((l) => l.type === "user" && startSeq(l) === seq);
    if (index >= 0) list?.scrollToIndex({ index, animated: false });
    await list?.measureScrollPosition();
    return index >= 0;
  };
  /** What follows the pinned message ends in view, so the list would go along with its end as more is read. */
  let fits = false;
  let settling = false;
  /** Puts the pinned message back after each page, until more follows it than the window holds. */
  const settle = async () => {
    if (settling) return;
    settling = true;
    try {
      for (let laid: unknown; fits && !gone && pinned() !== null && items() !== laid; ) {
        laid = items();
        await go(pinned()!);
        fits = await ended();
      }
    } finally {
      settling = false;
    }
  };
  effect(() => {
    items();
    void untracked(settle);
  });
  let jumps = 0;
  /** Goes to the user's message `seq`, reading the thread from there when it is not held. */
  const jump = async (seq: number) => {
    const n = ++jumps;
    const held = seq >= (props.events()[0]?.seq ?? Infinity);
    pinned.set(seq);
    const there = (await props.onJump!(seq)) && !gone && n === jumps && (await go(seq));
    if (gone || n !== jumps) return;
    // Again, as the rows there have their real heights only once drawn.
    fits = there;
    await settle();
    if (gone || n !== jumps) return;
    if (!there || (held && fits && !props.behind?.())) pinned.set(null);
    if (!held) forget();
    scrolled();
    void stand();
  };
  /** While a pressed row opens or closes the list does not follow its end. */
  const still = signal(false);
  let holds = 0;
  /** Makes `change`, which opens or closes the row `key`, and keeps the row where it was pressed. */
  const hold = async (key: string, change: () => void) => {
    const n = ++holds;
    const cell = cells.find((c) => c.key() === key);
    const [row, box] = await Promise.all([cell?.ref?.measure(), list?.measure()]);
    if (gone) return;
    still.set(true);
    // On the row: a list animates nothing asked of it.
    if (!reduceMotion()) cell?.ref?.animateLayout({ type: "easeOut", duration: duration("sheet"), bezier: EASE });
    change();
    const index = items().findIndex((line) => line.key === key);
    if (row && box && index >= 0) list?.scrollToIndex({ index, viewOffset: row.pagePosition.y - box.pagePosition.y, animated: false });
    await list?.measureScrollPosition();
    if (n !== holds) return;
    still.set(false);
    void pull(true);
  };
  /** When the turn that runs now began; null while its start is not held. */
  const since = computed(() => {
    const opener = items()[latest()];
    return opener ? timeOf(props.events(), startSeq(opener as Block)) : null;
  });
  const turns = platform.desktop && props.readTurns ? createTurns({ events: props.events, online: props.online, read: props.readTurns }) : null;
  props.readers?.add(atEnd);
  cleanup(() => props.readers?.delete(atEnd));
  /** An older page's text joined into the first row, which has a new key and grew at its top, so scroll back to what was shown: `offset` into that row's old text, `h0` high, or into the first of `rows`, those from the viewport's start on; when a call begun on that page took it in, the next one left starts the viewport. */
  const keep = async (head: Joined, rows: readonly string[], offset: number, h0: number | null) => {
    const at = span(head)[0];
    const k = items().findIndex((b) => b.type === head.type && span(b as Joined)[0] < at && span(b as Joined)[1] >= at);
    if (k < 0) return;
    if (rows[0] !== head.key) {
      const back = () => {
        const row = rows.map((key) => [key, laidOut().home().get(key) ?? -1] as const).find(([, i]) => i >= 0);
        if (row) list?.scrollToIndex({ index: row[1], viewOffset: row[0] === rows[0] ? -offset : 0, animated: false });
      };
      back();
      // The joined row above has its real height by now.
      await list?.measureScrollPosition();
      return back();
    }
    if (h0 === null) return console.warn(`flow: row ${rows[0]} had no cell; position not kept`);
    list?.scrollToIndex({ index: k, viewOffset: -offset, animated: false });
    await list?.measureScrollPosition();
    const h1 = await height(items()[k].key);
    if (h1 === null) return console.warn(`flow: no cell for joined row ${items()[k].key}; position not kept`);
    list?.scrollToIndex({ index: k, viewOffset: -(offset + h1 - h0), animated: false });
  };
  /** Events are held and none shows a row, as when all belong to a call begun above them, so there is nothing to lay out or scroll. */
  const bare = () => items().length === 0 && props.events().length > 0;
  /** Reads pages while no event held shows a row, the content is too short to scroll or, once the position is to be looked at, the viewport stands in reach of the thread's top. A read that brought nothing ends it until something moves or Core is back. */
  const pull = async (moved = false) => {
    // On opening, the list passes its start on the way to its end.
    look ||= moved && laid;
    const opened = laid;
    if (gone || reading || !props.online() || !(laid || bare())) return;
    reading = true;
    try {
      while (!gone && props.online() && props.more()) {
        const looks = look;
        look = false;
        const why = bare() ? "no event held shows a row" : !opened ? null : looks ? await near() : await short();
        if (gone || !why) return;
        console.info(`flow: reading an older page: ${why}`);
        const first = props.events()[0]?.seq;
        const before = jumps;
        let at: Awaited<ReturnType<ListRef["measureScrollPosition"]>> | undefined;
        let head: Joined | undefined;
        let rows: string[] = [];
        let h0: number | null = null;
        // Measured once the page arrives, so a scroll made while it was on the way is what stays in place.
        await props.onOlder(async () => {
          if (gone) return;
          at = await list?.measureScrollPosition();
          const first = items()[0];
          head = first?.type === "text" || first?.type === "thought" ? first : undefined;
          rows = at ? items().slice(at.index).map((b) => b.key) : [];
          h0 = head && rows[0] === head.key ? await height(head.key) : null;
        });
        if (gone || jumps !== before || props.events()[0]?.seq === first) return;
        if (at && head && rows.length > 0) await keep(head, rows, at.offset, h0);
      }
    } finally {
      reading = false;
      if ((look || !opened) && laid && props.online() && props.more() && !gone) void pull();
      void tidy();
    }
  };
  /** The first row of what row `k` is folded into, so that no line loses a call. */
  const lead = (k: number) => {
    const home = laidOut().home();
    while (k > 0 && !home.has(all()[k].key)) k--;
    return flat(all(), items(), home.get(all()[k].key) ?? 0);
  };
  let tidying = false;
  /** Where none could go: looking again takes milliseconds, so not before `SPARE` more blocks came or the viewport moved by as many rows. */
  let stuck: { blocks: number; top: number } | null = null;
  /** The viewport's height as last laid out. */
  let tall = 0;
  /** Drops what lies more than `KEEP` rows above the viewport once the thread has `ROOM` blocks, so one that runs for days stays as light as a new one. Asked on new events, on scrolling and after a page. */
  const tidy = async () => {
    if (tidying || reading || gone || !laid || !tall || !props.onTrim || from.length < ROOM) return;
    tidying = true;
    try {
      const at = await list?.measureScrollPosition();
      if (gone || reading || !at) return;
      // Folded, hundreds of rows may be a few lines: what stays above must fill the screens the list reads ahead for, or dropping it asks for it again.
      const screen = Math.ceil(tall / (ROW_HEIGHT + PART_GAP));
      if (at.index < (SCREENS + 1) * screen) return;
      const top = flat(all(), items(), at.index);
      if (top < KEEP + SPARE) return;
      if (stuck && Math.abs(from.length - stuck.blocks) < SPARE && Math.abs(top - stuck.top) < SPARE) return;
      const seq = trimAt(from, all(), lead(Math.min(top - KEEP, flat(all(), items(), at.index - SCREENS * screen))));
      stuck = seq === null ? { blocks: from.length, top } : null;
      if (seq === null) return;
      props.onTrim(seq);
      forget();
    } catch (err) {
      console.warn(`flow: dropping the rows far above the viewport failed; tried again on the next event or scroll: ${err}`);
    } finally {
      tidying = false;
    }
  };
  /** Lets go of the changes read for turns no longer held; a page read back asks for them again. */
  const forget = () => {
    const held = new Set(all().map((r) => r.key));
    diffs.set(new Map([...diffs()].filter(([key]) => held.has(key))));
    for (const keys of [asked, later, failed, landed]) for (const key of keys.keys()) if (!held.has(key)) keys.delete(key);
  };
  effect(() => {
    all();
    void untracked(tidy);
  });
  effect(() => {
    if (bare() && props.more() && props.online()) void untracked(() => pull());
  });
  const first = computed(() => props.events()[0]?.seq);
  effect(() => {
    first();
    void untracked(() => pull(true));
  });
  let was = props.online();
  effect(() => {
    const now = props.online();
    if (now && !was) void pull(true);
    was = now;
  });
  return (
    <View class="flex-1" style={{ minHeight: 0 }}>
      <List
        ref={(r) => {
          list = r;
          props.listRef?.(r);
        }}
        testID="flow"
        class="flex-1"
        each={items()}
        keyExtractor={(block) => block.key}
        initialScrollAtEnd
        alignment="bottom"
        // Not `animated`: rows that keep coming outrun the animation, and the list then stops following its end.
        maintainVisibleContentPosition={still() ? {} : { autoscrollToBottomThreshold: FOLLOW }}
        onScroll={(e) => {
          following = e.offset.y + e.size.height >= e.contentSize.height - FOLLOW;
          scrolled();
          void tidy();
          void stand();
          if (e.offset.y < e.size.height) void pull(true);
        }}
        onLayout={(e) => (tall = e.bounds.size.height)}
        onLoadMoreAtStart={() => void pull(true)}
        contentStyle={{ paddingHorizontal: columnPadX(windowSize().width), paddingVertical: PAD_Y, gap: PART_GAP }}
        footer={() => (
          <View style={chatColumn()}>
            {active() && props.retryAt?.() == null ? <Working thinking={() => items().at(-1)?.type === "thought"} since={since} still={() => props.events().at(-1)?.at ?? null} /> : null}
            {props.status() === "stuck" ? (
              <StuckFooter events={props.events} canContinue={() => (props.canContinue ? props.canContinue() : props.online())} onContinue={props.onContinue} />
            ) : null}
          </View>
        )}
      >
        {(block, index) => {
          const kind = computed(() => block().type);
          const cell: (typeof cells)[number] = { key: () => block().key, laid: false };
          cells.push(cell);
          const enter = entry();
          const key = computed(() => block().key);
          effect(() => enter.play(arrivals.take(key())));
          cleanup(() => cells.splice(cells.indexOf(cell), 1));
          // A reused cell reports no layout when its height stays the same, so taking the last row counts as well.
          effect(() => {
            if (laid || index() !== items().length - 1 || !cell.laid) return;
            laid = true;
            void untracked(() => pull());
          });
          return (
            <View
              ref={(r) => (cell.ref = r)}
              testID={`block:${block().key}`}
              // A row with actions holds the space below it, where they stand, so that the next row does not cover them.
              style={{ ...chatColumn(), paddingTop: isStep(kind()) || kind() === "worked" || (platform.desktop && below().has(block().key)) ? 0 : BLOCK_GAP - PART_GAP, paddingBottom: acts(block()) ? BLOCK_GAP - PART_GAP : 0, ...enter.style }}
              onLayout={() => {
                cell.laid = true;
                const opened = !laid && index() === items().length - 1;
                laid ||= opened;
                if (!opened && !unsettled && (index() > 0 || !laid)) return;
                unsettled = false;
                void pull();
              }}
            >
              {kind() === "user" ? <UserBlock block={block as () => Extract<Row, { type: "user" }>} actions={{ online: props.online, running, onEdit: props.onEdit, onRewind: props.onRewind && rewind, rewindable: () => rewindable((block() as Extract<Row, { type: "user" }>).turn), onUndo: props.onUndo, rewound: () => rewoundKey() === block().key, partly: () => props.partly?.() === true }} /> : null}
              {kind() === "text" ? (
                <TextBlock
                  block={block as BlockOf<"text">}
                  streaming={() => props.online() && props.status() === "running" && block().key === last()}
                  ended={() => answers().get(block().key) ?? null}
                  onQuote={props.onQuote}
                />
              ) : null}
              {kind() === "calls" ? <CallsBlock line={block as () => Calls} onToggle={() => void hold(block().key, () => toggles.toggleLine(block() as Calls, (block() as Calls).calls.flatMap((c) => subs(inside(), c))))} /> : null}
              {kind() === "worked" ? <WorkedRow line={block as () => Worked} toggles={toggles} onToggle={() => void hold(block().key, () => (toggles.open().has(block().key) ? toggles.set("open", block().key, false) : toggles.opened(block().key)))} /> : null}
              {kind() === "retry" && index() > 0 ? <View testID={block().key} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 1, backgroundColor: token("border") }} /> : null}
              {kind() === "retry" && inLive(index()) && props.retryAt?.() != null ? <RetryWait at={() => props.retryAt!() ?? 0} limit={() => props.limitWait?.() === true} /> : null}
              {kind() === "plan" ? <PlanCard block={block as BlockOf<"plan">} live={() => inLive(index())} /> : null}
              {kind() === "done" ? <NoteRow testID={block().key} glyph="check" title={t("flow.status.done")} detail={null} /> : null}
              {kind() === "asked" ? <AskedRow block={block as BlockOf<"asked">} /> : null}
            {kind() === "error" ? (
                <NoteRow testID={block().key} glyph="alert" title={t((block() as Extract<Row, { type: "error" }>).reason.key)} detail={(block() as Extract<Row, { type: "error" }>).reason.detail} />
              ) : null}
              {kind() === "changes" ? (
                <ChangesCard
                  row={block as () => Changes}
                  changed={() => diffs().get(block().key) ?? null}
                  fresh={landed.delete(block().key)}
                  isOpen={(path) => openFiles().has(`${block().key}\n${path}`)}
                  onToggle={(path) => {
                    const id = `${block().key}\n${path}`;
                    const next = new Set(openFiles());
                    if (!next.delete(id)) next.add(id);
                    openFiles.set(next);
                  }}
                />
              ) : null}
              {kind() === "tool" ? <ToolBlock block={block as BlockOf<"tool">} toggles={toggles} live={() => inLive(index())} under={() => under().has(block().key)} subs={() => subs(inside(), block() as Call)} failed={() => failures(inside(), block() as Call)} onToggle={(change) => void hold(block().key, change)} /> : null}
              {kind() === "thought" ? <ThoughtBlock block={block as BlockOf<"thought">} /> : null}
              {kind() === "consult" ? <ConsultBlock block={block as BlockOf<"consult">} online={props.online} onOpen={props.onOpen} /> : null}
            </View>
          );
        }}
      </List>
      <Jump
        away={away}
        news={news}
        onPress={() => {
          jumps++;
          void props.onJump?.(null);
          pinned.set(null);
          list?.scrollToEnd({ animated: !active() && !reduceMotion() });
        }}
      />
      {turns ? <Timeline turns={turns} at={() => (away() ? top() : newest())} onJump={(seq) => void jump(seq)} /> : null}
    </View>
  );
}
