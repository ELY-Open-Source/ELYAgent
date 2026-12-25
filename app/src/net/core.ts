import { batch, signal } from "nsh";
import { readFile } from "fs/promises";
import { homedir } from "os";
import { connect } from "websocket";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Command } from "../protocol/Command";
import type { Create } from "../protocol/Create";
import type { DeployState } from "../protocol/DeployState";
import type { Failure } from "../protocol/Failure";
import type { Frame } from "../protocol/Frame";
import type { Machine } from "../protocol/Machine";
import type { Reply } from "../protocol/Reply";
import type { Request } from "../protocol/Request";
import type { Session } from "../protocol/Session";
import type { SkippedSession } from "../protocol/SkippedSession";
import type { Status } from "../protocol/Status";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { checked, contiguous } from "./shapes";

/** One text connection to a Core; `read` gives null once it closes. */
export type Link = { write(data: string): Promise<void>; read(): Promise<string | Uint8Array | null>; close(): unknown };
export type Dial = () => Promise<Link>;
/** `unreachable`: the last attempt found no Core: no core.json, or nothing listening on its port. */
export type ConnState = "connecting" | "open" | "reconnecting" | "unreachable";

type Method = Request["method"];
type Params<M extends Method> = Extract<Request, { method: M }> extends { params: infer P } ? P : undefined;
type Result<M extends Method> = Extract<Reply, { method: M }> extends { result: infer R } ? R : undefined;
type Waiter = { resolve: (reply: Reply) => void; reject: (error: Error) => void };

export const VERSION = 4;
/** Dial errors that mean no Core runs; others (a refused token) keep the waiting state. */
const NO_CORE = ["ENOENT", "ECONNREFUSED"];
/** The first wait and the longest, for a machine the directory lists as online and for one it lists as offline (A34, A117). */
const [WAIT, LONGEST, LONGEST_AWAY] = [500, 8_000, 60_000];
/** The protocol has no ping: after this much silence the client asks for `sessions.list`, and drops the link when that stays unanswered as long. */
const QUIET = 15_000;
/** A view at its end that misses more events than this starts again from the newest page. */
const FAR = 400;

export class Failed extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
  }
}

/** What a view still knows of the events before its first: the turn they end in, whether that turn called a tool, its plan with the seq it began at, and the last status; null when unknown. */
export type Head = { turn: number | null; called: boolean; plan: { first: number; last: number; steps: readonly Step[] } | null; status: Status | null };
export const NO_HEAD: Head = { turn: null, called: false, plan: null, status: null };

/** The event begins a turn other than `turn`: a user's message, unless it joined the turn that ran, or the running status of a retry. */
export const opens = (e: ThreadEvent, turn: number | null) => (e.type === "user" && !e.joined) || (e.type === "status" && e.status === "running" && e.turn !== undefined && e.turn !== turn);

/** The event names a tool call, as the one that starts it does; a form only has one for apps that know no forms. */
const begins = (e: ThreadEvent) => (e.type === "tool" ? e : e.type === "permission" && !e.questions ? e.tool : null)?.title != null;

/** The head left by `events` that follow `head`. */
export function headAfter(head: Head, events: readonly ThreadEvent[]): Head {
  let { turn, called, plan, status } = head;
  for (const e of events) {
    if (opens(e, turn)) [turn, called, plan] = [(e as { turn?: number }).turn ?? null, false, null];
    if (e.type === "user") turn ??= e.turn ?? null;
    if (e.type === "status") status = e.status;
    if (begins(e)) called = true;
    if (e.type === "plan") plan = { first: plan?.first ?? e.seq, last: e.seq, steps: e.steps };
  }
  return { turn, called, plan, status };
}

/** The steps of a plan let go between its turn's first and last: what it said is no longer known. */
const FORGOTTEN: Step[] = [];

/** Adds to `told` what tells the head after any of `events`, which follow `head`: users' messages without their text, each turn's first call, statuses, and each turn's first and last plan, those between them told only by one that is `FORGOTTEN`. */
function tell(told: ThreadEvent[], head: Head, events: readonly ThreadEvent[]): void {
  let { turn, called } = head;
  const plan = (before: number) => {
    const i = told.findLastIndex((m, i) => i < before && (m.type === "plan" || opens(m, null)));
    return told[i]?.type === "plan" ? i : -1;
  };
  for (const e of events) {
    const { seq, at } = e;
    if (opens(e, turn)) [turn, called] = [(e as { turn?: number }).turn ?? null, false];
    if (begins(e) && !called) {
      called = true;
      told.push({ seq, at, type: "tool", id: "", title: "" });
    } else if (e.type === "user") told.push({ seq, at, type: "user", text: "", turn: e.turn, joined: e.joined });
    else if (e.type === "status") told.push(e);
    else if (e.type === "plan") {
      const last = plan(told.length);
      const before = last > 0 ? plan(last) : -1;
      if (before >= 0 && (told[before] as typeof e).steps === FORGOTTEN) told.splice(last, 1);
      else if (before >= 0) told[last] = { ...(told[last] as typeof e), steps: FORGOTTEN };
      told.push(e);
    }
  }
}

/** The number of the last turn among `events`: a user message's, or a running status's when a turn restarted without one. */
export function latestTurn(events: readonly ThreadEvent[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if ((e.type === "user" || e.type === "status") && e.turn != null) return e.turn;
  }
  return null;
}

/** The events of one thread in sequence order, each once. */
export class ThreadView {
  private list: ThreadEvent[] = [];
  private readonly changed = signal(0);
  private changes = 0;
  /** The events held, one array that grows in place: copying it for each event would cost milliseconds in a long thread. */
  readonly events = (): readonly ThreadEvent[] => {
    this.changed();
    return this.list;
  };
  /** The latest turn's number among the events seen, kept when `trim` drops the event that gave it. */
  readonly turn = signal<number | null>(null);
  /** What came before `events`, set with them. */
  head: Head = NO_HEAD;
  /** What `tell` keeps of the events seen without a gap, those from the seq `from` to `to`, and the head after them. */
  private told: { from: number; to: number; events: ThreadEvent[]; head: Head } | null = null;
  /** A jump let go of the thread's end, which was not read again since. */
  behind = false;
  /** Counts what changes where the view stands: jumps, asked or called off, and starting again; a jump ends once another came. */
  moves = 0;
  /** The place last asked for; null for the thread's end. */
  asked: number | null = null;
  /** True once the view holds the thread's first event. */
  readonly complete = signal(false);
  /** Counts the times the view let go of its events to start again from the newest page. */
  readonly restarts = signal(0);
  /** What shows the view, each telling whether it stands at the end. */
  readonly readers = new Set<() => boolean>();
  /** Pushes that arrive before the first read are held, so they cannot become the start of the thread. */
  private held: ThreadEvent[] | null = [];
  constructor(readonly session: string, readonly thread: string) {}

  /** Adds a pushed event; false when it leaves a gap. */
  push(event: ThreadEvent): boolean {
    if (this.held) {
      this.held.push(event);
      return true;
    }
    return this.add([event]);
  }

  /** Adds a coalesced batch of pushed events; false when any event leaves a gap. */
  pushMany(events: ThreadEvent[]): boolean {
    if (this.held) {
      this.held.push(...events);
      return true;
    }
    return this.add(events);
  }

  /** Adds a page read from Core, then any pushes held before the first read; false, taking nothing, when the page itself has a gap. */
  page(events: ThreadEvent[]): boolean {
    const held = this.held ?? [];
    this.held = null;
    if (!contiguous(events)) return false;
    if (this.last() === null && !events.length && !held.length) this.complete.set(true);
    return this.add([...events, ...held]);
  }

  /** Starts again from `page`, the newest one, as a view just opened does. */
  restart(page: ThreadEvent[]): void {
    this.moves++;
    batch(() => {
      this.turn.set(null);
      this.jump(page);
      this.behind = false;
      this.restarts.set(this.restarts() + 1);
    });
  }

  /** Holds `page`, from anywhere in the thread, instead of its events; those after it are read on from there. */
  jump(page: ThreadEvent[]): void {
    batch(() => {
      this.note(this.list);
      this.place(page[0].seq);
      this.list = [];
      this.behind = true;
      this.append(true, page);
    });
  }

  /** Takes in those of `events` that follow the ones seen. */
  private note(events: readonly ThreadEvent[]): void {
    if (!events.length) return;
    const first = events[0].seq;
    this.told ??= { from: first, to: first - 1, events: [], head: NO_HEAD };
    const fresh = events.slice(Math.max(0, this.told.to + 1 - first));
    tell(this.told.events, this.told.head, fresh);
    this.told.head = headAfter(this.told.head, fresh);
    this.told.to += fresh.length;
  }

  /** Sets the head of a view that begins at `seq`, from what was seen before it; away from that nothing is known. */
  private place(seq: number): void {
    if (this.told && (seq < this.told.from || seq > this.told.to + 1)) this.told = null;
    const head = headAfter(NO_HEAD, this.told?.events.filter((e) => e.seq < seq) ?? []);
    this.head = head.plan?.steps === FORGOTTEN ? { ...head, plan: null } : head;
  }

  /** Puts a page read before the first event in front; false when it leaves a gap or does not end right before it. */
  prepend(events: ThreadEvent[]): boolean {
    const first = this.first();
    if (first === null || !events.length || events[events.length - 1].seq !== first - 1 || !contiguous(events)) return false;
    this.place(events[0].seq);
    batch(() => {
      if (events[0].seq === 1) this.complete.set(true);
      if (this.turn() === null) this.turn.set(latestTurn(events));
      this.hold(events.concat(this.list));
    });
    return true;
  }

  /** Drops the events before `seq`, which `older` reads back; not while one of them asks for a permission nobody answered. */
  trim(seq: number): boolean {
    const events = this.events();
    const cut = events.length ? seq - events[0].seq : 0;
    if (cut <= 0 || cut >= events.length) return false;
    const gone = events.slice(0, cut);
    const answered = new Set(events.flatMap((e) => (e.type === "permission" && e.outcome ? [e.id] : [])));
    if (gone.some((e) => e.type === "permission" && !answered.has(e.id))) return false;
    this.note(gone);
    if (this.told!.to === seq - 1) this.head = this.told!.head;
    else this.place(seq);
    batch(() => {
      this.complete.set(false);
      this.hold(events.slice(cut));
    });
    return true;
  }

  private hold(list: ThreadEvent[]): void {
    this.list = list;
    this.changed.set(++this.changes);
  }

  first(): number | null {
    const events = this.events();
    return events.length ? events[0].seq : null;
  }

  last(): number | null {
    const events = this.events();
    return events.length ? events[events.length - 1].seq : null;
  }

  /** The event `seq` is in the view. */
  holds(seq: number): boolean {
    const first = this.first();
    return first !== null && first <= seq && seq <= this.last()!;
  }

  /** Appends the events that continue the sequence; false when one leaves a gap. */
  add(events: ThreadEvent[]): boolean {
    let last = this.last();
    const empty = last === null;
    const fresh: ThreadEvent[] = [];
    for (const event of events) {
      if (last !== null && event.seq <= last) continue;
      if (last !== null && event.seq !== last + 1) {
        this.append(empty, fresh);
        return false;
      }
      fresh.push(event);
      last = event.seq;
    }
    this.append(empty, fresh);
    return true;
  }

  /** The first events of an empty view decide whether it holds the thread's start. */
  private append(empty: boolean, fresh: ThreadEvent[]): void {
    if (!fresh.length) return;
    batch(() => {
      if (empty) this.complete.set(fresh[0].seq === 1);
      this.turn.set(Math.max(latestTurn(fresh) ?? 0, this.turn() ?? 0) || null);
      for (const event of fresh) this.list.push(event);
      this.hold(this.list);
    });
  }
}

/** A Core over one machine's tunnel: reconnects on its own and keeps the open thread filled from the last sequence it holds. */
export class Core {
  readonly state = signal<ConnState>("connecting");
  /** True while the Core said hello with another protocol than this app speaks, older or newer. */
  readonly foreign = signal(false);
  readonly sessions = signal<Session[]>([]);
  /** True once this connection's `sessions.list` came back; until then `sessions` may be an earlier Core's. */
  readonly listed = signal(false);
  /** The automation list as Core last pushed or listed it. */
  readonly automations = signal<AutomationEntry[]>([]);
  /** Why this connection's `automations.list` failed; null once it answered. */
  readonly automationsError = signal<string | null>(null);
  /** Why Core's automation scheduler is paused, from its hello and each automation push; null while it runs. */
  readonly automationsHalted = signal<string | null>(null);
  /** The sessions Core could not open at startup, as its last hello gave them; none from a Core that does not say. */
  readonly skipped = signal<readonly SkippedSession[]>([]);
  /** How many more it could not open than that hello names. */
  readonly skippedMore = signal(0);
  /** Where `link.deploy` stands as Core holds it, from its hello and pushes. */
  readonly deploy = signal<DeployState | null>(null);
  /** Whether this app's `link.deploy` call is out. */
  readonly deployStarting = signal(false);
  /** Why this app's last `link.deploy` call was refused; null once one is accepted or Core shows a deploy started since. */
  readonly deployRefused = signal<string | null>(null);
  /** When the deploy Core showed as this app's last `link.deploy` call went out had started. */
  private deployBefore: number | null = null;
  /** The tables of slash commands read from this Core, by the name `offers` gives each; one name is one table in every session. */
  private readonly tables = signal<ReadonlyMap<string, readonly Command[]>>(new Map());
  /** Those being read, and how many reads have ended. */
  private readonly asked = new Set<string>();
  private readonly tableReads = signal(0);
  /** Pushes seen: a list reply that crossed a push is older than it. */
  private automationPushes = 0;
  private link: Link | null = null;
  private next = 1;
  private waiting = new Map<number, Waiter>();
  private threads = new Map<string, ThreadView>();
  /** Core pushes the events of the thread a connection read last, so only this view is live. */
  private current: ThreadView | null = null;
  /** Counts opens and leaves, so a read sent before one is ignored even when the same view is opened again. */
  private opened = 0;
  /** Each thread's page read in flight, by the first event it reads before. */
  private reading = new Map<string, number>();
  private filling = new Map<string, Promise<boolean>>();
  /** Each thread's fill that has not begun, and the open it is for. */
  private queued = new Map<string, { opened: number; run: Promise<boolean> }>();
  /** Each thread being filled: settles when its read under way has ended, false when that dropped the link. */
  private landing = new Map<string, { page: Promise<boolean>; settle: (ok: boolean) => void }>();
  /** Sessions confirmed on this connection (id -> latest snapshot); cleared on hello and removed only by delete pushes. */
  private confirmed = new Map<string, Session>();
  /** Sessions deleted on this connection so stale replies or snapshots never resurrect them. */
  private deleted = new Set<string>();
  /** True once the first `sessions.list` on this connection returned; until then `sessions` keeps the pre-reconnect display list. */
  private synced = false;
  private stopped = false;
  private attempt = 0;
  private away = false;
  private dialGen = 0;
  private wakePause: (() => void) | null = null;
  /** Links dropped, and the waker of each live pump, so a pump ends whether or not its close settles. */
  private dropped = new WeakSet<Link>();
  private wakes = new WeakMap<Link, () => void>();
  /** What ends with this Core beside its own link. */
  readonly closing = new Set<() => void>();

  constructor(
    readonly dial: Dial,
    private readonly pause: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
    readonly quiet = QUIET,
  ) {}

  /** Connects and reconnects until `close`, waiting 0.5–8 s (up to 60 s while `away`) before each attempt after one that failed or closed before its resync finished. */
  async run(): Promise<void> {
    while (!this.stopped) {
      if (this.attempt > 0) {
        const delay = Math.min(WAIT * 2 ** (this.attempt - 1), this.away ? LONGEST_AWAY : LONGEST);
        await new Promise<void>((done) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (this.wakePause === finish) this.wakePause = null;
            done();
          };
          this.wakePause = finish;
          void this.pause(delay).then(finish, finish);
        });
        if (this.stopped) return;
      }
      const gen = this.dialGen;
      this.attempt += 1;
      let link: Link;
      try {
        link = await this.dial();
      } catch (e) {
        console.warn(`core: connect attempt ${this.attempt} failed: ${e}`);
        if (this.dialGen !== gen) {
          this.attempt = 0;
          continue;
        }
        this.state.set(NO_CORE.includes((e as { code?: string }).code ?? "") ? "unreachable" : this.state() === "unreachable" ? "reconnecting" : this.state());
        continue;
      }
      if (this.stopped) {
        this.drop(link);
        return;
      }
      if (this.dialGen !== gen) {
        this.drop(link);
        this.attempt = 0;
        continue;
      }
      this.link = link;
      await this.pump(link);
      this.link = null;
      this.synced = false;
      this.listed.set(false);
      this.deploy.set(null);
      for (const waiter of this.waiting.values()) waiter.reject(new Error("core: connection closed"));
      this.waiting.clear();
      if (!this.stopped) {
        if (this.dialGen !== gen) this.attempt = 0;
        console.warn("core: connection closed, reconnecting");
        this.state.set("reconnecting");
      }
    }
  }

  /** Drops the current link and wakes backoff so the loop redials immediately while preserving watched threads. */
  reconnect(): void {
    if (this.stopped) return;
    this.dialGen += 1;
    this.attempt = 0;
    const wake = this.wakePause;
    this.wakePause = null;
    wake?.();
    if (this.link) this.drop(this.link);
  }

  /** Whether the directory lists the machine as offline; one back online is dialled at once, and a link that is up stays. */
  setAway(away: boolean): void {
    const back = this.away && !away;
    this.away = away;
    if (!back) return;
    this.attempt = 0;
    this.wakePause?.();
  }

  close(): void {
    this.stopped = true;
    this.forget();
    const wake = this.wakePause;
    this.wakePause = null;
    wake?.();
    if (this.link) this.drop(this.link);
    for (const end of this.closing) end();
  }

  /** The thread's view, made on first use; only `watch` reads into it. */
  view(session: string, thread: string): ThreadView {
    const key = `${session}/${thread}`;
    let view = this.threads.get(key);
    if (!view) {
      view = new ThreadView(session, thread);
      this.threads.set(key, view);
    }
    return view;
  }

  /** Lets go of the views of sessions this machine no longer has, all once the Core is closed, but the open one's. */
  private forget(): void {
    const present = this.present();
    const gone = (id: string) => this.stopped || this.deleted.has(id) || present?.includes(id) === false;
    for (const [key, view] of this.threads) if (view.session !== this.current?.session && gone(view.session)) this.threads.delete(key);
  }

  /** Settles once the read under way has ended (at once when none runs), false when it dropped the link; a running thread always has more to read, so catching up may never end. */
  arrived(view: ThreadView): Promise<boolean> {
    const key = `${view.session}/${view.thread}`;
    return this.landing.get(key)?.page ?? this.filling.get(key) ?? Promise.resolve(true);
  }

  /** Opens the thread: reads it after its last event, which also makes it the thread Core pushes, now and after every reconnect. */
  watch(session: string, thread: string): ThreadView {
    const view = this.view(session, thread);
    this.current = view;
    this.opened += 1;
    this.forget();
    if (this.state() === "open") this.fill(view);
    return view;
  }

  /** Closes the open thread: tells Core to clear the watch, dropping the link if unwatch fails while still left. */
  leave(): void {
    if (this.current === null) return;
    this.current = null;
    const opened = ++this.opened;
    this.forget();
    const link = this.link;
    if (link && this.state() === "open") {
      this.call("thread.read", { session: "", thread: "", after: null, before: null, unwatch: true }).catch((e) => {
        if (this.opened === opened && this.link === link) {
          console.error(`core: thread.read(unwatch) failed, dropping the connection: ${e}`);
          this.drop(link);
        } else {
          console.warn(`core: thread.read(unwatch) failed after state changed: ${e}`);
        }
      });
    }
  }

  /** Drops the view's events before `seq` to keep a long thread light, unless a page before its first event is on the way. */
  trim(view: ThreadView, seq: number): boolean {
    return !this.reading.has(`${view.session}/${view.thread}`) && view.trim(seq);
  }

  /** Reads the page before the thread's first event, one page at a time, until the thread's start; `ready` runs after the page arrives and before it lands. Without it only the open thread is read; with it also the main thread beside an open Worker, and the pushes then go back to the Worker. */
  async older(view: ThreadView, ready?: () => Promise<void>): Promise<void> {
    const first = view.first();
    const key = `${view.session}/${view.thread}`;
    const beside = ready !== undefined && view.thread === "main" && this.current !== null && this.current !== view && this.current.session === view.session;
    if ((this.current !== view && !beside) || this.reading.get(key) === first || view.complete() || first === null || this.state() !== "open") return;
    const opened = this.opened;
    const link = this.link;
    this.reading.set(key, first);
    try {
      let page: ThreadEvent[];
      try {
        page = checked(await this.call("thread.read", { session: view.session, thread: view.thread, before: first }));
        await ready?.();
      } finally {
        // Open the lock before the page lands, so the read it asks for is not dropped.
        if (this.reading.get(key) === first) this.reading.delete(key);
        if (beside && this.opened === opened && this.current) void this.fill(this.current);
      }
      if (view.first() !== first) return void console.info(`core: ${key} moved on while the page before ${first} was read; dropped`);
      if (!view.prepend(page)) throw new Error(`a page before ${first} left a gap or did not end right before it`);
    } catch (e) {
      if (this.opened !== opened) {
        console.warn(`core: reading before ${first} in ${key} failed after it was left: ${e}`);
      } else if (e instanceof Failed && (e.failure.kind === "session_not_found" || e.failure.kind === "thread_not_found")) {
        console.warn(`core: reading before ${first} in ${key} failed: ${e.failure.kind}`);
      } else {
        console.error(`core: reading before ${first} in ${key} failed, dropping the connection: ${e}`);
        if (link) this.drop(link);
      }
    }
  }

  /** Brings the event `seq` of the open thread into its view: when not held the view starts again there, and the rest is read on after it. False when it could not or another jump came after it; null only calls off the one on its way. */
  async jump(view: ThreadView, seq: number | null): Promise<boolean> {
    const move = ++view.moves;
    view.asked = seq;
    if (seq === null) return false;
    if (view.holds(seq)) return true;
    if (this.current !== view || this.state() !== "open") return false;
    const opened = this.opened;
    try {
      const page = checked(await this.call("thread.read", { session: view.session, thread: view.thread, after: seq - 1 }));
      if (this.opened !== opened || view.moves !== move) return false;
      if (page[0]?.seq !== seq || !contiguous(page)) throw new Error("the page does not start there");
      if (!view.holds(seq)) view.jump(page);
    } catch (e) {
      console.error(`core: jumping to ${seq} in ${view.session}/${view.thread} failed: ${e}`);
      return false;
    }
    void this.fill(view);
    return true;
  }

  /** The slash commands `session` offers: those it came with, from a Core that sends them along, else the table it names once `readCommands` has read it. */
  commands(session: Session): readonly Command[] {
    return session.commands ?? (session.offers === undefined ? undefined : this.tables().get(session.offers)) ?? [];
  }

  /** Whether the table `session` names is on its way, asked of it or of another that names the same. */
  readingCommands({ offers }: Pick<Session, "offers">): boolean {
    this.tableReads();
    return offers !== undefined && this.asked.has(offers);
  }

  /** Takes in `tables`, but for those no session names any more. */
  private keepTables(tables: Iterable<[string, readonly Command[]]>): void {
    const named = new Set(this.sessions().map((s) => s.offers));
    const kept = new Map([...tables].filter(([name]) => named.has(name)));
    if (kept.size !== this.tables().size) this.tables.set(kept);
  }

  /** Reads the table `session` names unless it is held or on its way; one that fails is read when asked for again. */
  async readCommands({ id, offers }: Pick<Session, "id" | "offers">): Promise<void> {
    if (offers === undefined || this.tables().has(offers) || this.asked.has(offers) || this.state() !== "open") return;
    this.asked.add(offers);
    try {
      const got = await this.call("session.commands", { session: id });
      this.keepTables([...this.tables(), [got.offers, got.commands]]);
    } catch (e) {
      console.warn(`core: reading the slash commands of ${id} failed: ${e}`);
    } finally {
      this.asked.delete(offers);
      this.tableReads.set(this.tableReads() + 1);
    }
  }

  /** Creates a session while respecting concurrent delete or newer pushes so a deleted session is never re-inserted. */
  async create(req: Create): Promise<{ session: Session; live: boolean }> {
    const link = this.link;
    const created = await this.call("session.create", req);
    if (this.link !== link || this.deleted.has(created.id)) return { session: created, live: false };
    this.applySession(created);
    return { session: this.confirmed.get(created.id) ?? created, live: true };
  }

  /** The sessions that exist on this machine, those Core could not open among them; null until this connection has listed them, and while its hello leaves some unnamed. What is not here was deleted. */
  present(): string[] | null {
    return this.listed() && this.skippedMore() === 0 ? [...this.sessions(), ...this.skipped()].map((s) => s.id) : null;
  }

  /** Takes the deploy Core holds; a deploy started after this app's last call supersedes its refusal, which may have lost only its reply. */
  private held(state: DeployState | null): void {
    this.deploy.set(state);
    if (state && state.started !== this.deployBefore) this.deployRefused.set(null);
  }

  /** Asks Core to start `link.deploy`; its steps and outcome arrive in `deploy`. */
  async startDeploy(): Promise<void> {
    if (this.deployStarting()) return;
    this.deployStarting.set(true);
    this.deployRefused.set(null);
    this.deployBefore = this.deploy()?.started ?? null;
    try {
      await this.call("link.deploy");
    } catch (e) {
      console.error(`core: link.deploy failed: ${e}`);
      this.deployRefused.set(e instanceof Failed ? e.failure.message : String(e));
    } finally {
      this.deployStarting.set(false);
    }
  }

  async call<M extends Method>(method: M, ...params: Params<M> extends undefined ? [] : [Params<M>]): Promise<Result<M>> {
    const link = this.link;
    if (!link || this.state() !== "open") throw new Error(`core: ${method} while not connected`);
    const id = this.next++;
    const reply = new Promise<Reply>((resolve, reject) => this.waiting.set(id, { resolve, reject }));
    reply.catch(() => {});
    let started: Promise<void>;
    try {
      started = link.write(JSON.stringify(params.length ? { id, method, params: params[0] } : { id, method }));
    } catch (e) {
      started = Promise.reject(e);
    }
    const sent = started.catch((e) => {
      this.waiting.delete(id);
      console.error(`core: sending ${method} failed: ${e}`);
      throw e;
    });
    sent.catch(() => {});
    // A link that closes while the write hangs rejects the reply, which ends the call.
    await Promise.race([sent, reply]);
    const settled = (await reply) as { result?: Result<M> };
    return settled.result as Result<M>;
  }

  /** Reads frames until the link closes, fails, sends something unusable, or stays silent through a probe. */
  private async pump(link: Link): Promise<void> {
    let next = link.read();
    let probed = false;
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silent = new Promise<"silent">((done) => (timer = setTimeout(() => done("silent"), this.quiet)));
      // A fresh waker each frame, so no reaction piles up on one that never settles; a drop is checked again after the wait, as a frame may win the race.
      const dead = new Promise<"dead">((done) => this.wakes.set(link, () => done("dead")));
      let data: string | Uint8Array | null | "silent" | "dead";
      try {
        data = this.dropped.has(link) ? "dead" : await Promise.race([dead, next, silent]);
      } catch (e) {
        console.warn(`core: read failed: ${e}`);
        return;
      } finally {
        clearTimeout(timer);
      }
      if (data === "dead" || this.dropped.has(link)) {
        console.warn("core: connection dropped");
        next.then(() => {}, (e) => console.warn(`core: read on the dropped connection failed: ${e}`));
        return;
      }
      if (data === "silent") {
        if (probed || this.state() !== "open") {
          console.warn(`core: no frame for ${this.quiet} ms, dropping the connection`);
          next.then(() => {}, (e) => console.warn(`core: read on the dropped connection failed: ${e}`));
          this.drop(link);
          return;
        }
        probed = true;
        this.list().catch((e) => console.warn(`core: probe failed: ${e}`));
        continue;
      }
      if (data === null) return;
      probed = false;
      next = link.read();
      try {
        this.handle(link, JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Frame);
      } catch (e) {
        console.error(`core: unusable frame, dropping the connection: ${e}`);
        next.then(() => {}, (e) => console.warn(`core: read on the dropped connection failed: ${e}`));
        this.drop(link);
        return;
      }
    }
  }

  private handle(link: Link, frame: Frame): void {
    switch (frame.type) {
      case "hello":
        this.foreign.set(frame.version !== VERSION);
        this.skipped.set(frame.skipped ?? []);
        this.skippedMore.set(frame.skipped_more ?? 0);
        this.automationsHalted.set(frame.halted ?? null);
        this.held(frame.deploy ?? null);
        if (frame.version !== VERSION) {
          console.error(`core: protocol version ${frame.version}, this app speaks ${VERSION}`);
          this.drop(link);
          return;
        }
        this.confirmed.clear();
        this.deleted.clear();
        this.synced = false;
        this.state.set("open");
        this.resync(link);
        return;
      case "reply":
        if (frame.reply.method === "session.config" || frame.reply.method === "session.goal" || frame.reply.method === "session.swarm" || frame.reply.method === "session.permit" || frame.reply.method === "session.queue" || frame.reply.method === "session.update") {
          this.applySession(frame.reply.result);
        }
        this.settle(frame.id, (w) => w.resolve(frame.reply));
        return;
      case "fail":
        this.settle(frame.id, (w) => w.reject(new Failed(frame.error)));
        return;
      case "session": {
        if (frame.session === null) {
          this.deleted.add(frame.id);
          this.confirmed.delete(frame.id);
          this.forget();
          if (this.skipped().some((s) => s.id === frame.id)) this.skipped.set(this.skipped().filter((s) => s.id !== frame.id));
          if (this.synced) this.publish();
        } else {
          this.applySession(frame.session);
        }
        return;
      }
      case "event": {
        const view = this.current;
        const [event] = checked([frame.event]);
        if (view?.session === frame.session && view.thread === frame.thread && !view.push(event)) this.fill(view);
        return;
      }
      case "events": {
        const events = checked(frame.events);
        const view = this.current;
        if (view?.session === frame.session && view.thread === frame.thread && !view.pushMany(events)) this.fill(view);
        return;
      }
      case "automations":
        this.automationPushes++;
        this.automations.set(frame.automations);
        this.automationsError.set(null);
        return;
      case "halted":
        this.automationsHalted.set(frame.halted ?? null);
        return;
      case "deploy":
        this.held(frame.deploy ?? null);
        return;
      default:
        throw new Error(`unknown frame type ${(frame as { type?: unknown }).type}`);
    }
  }

  private settle(id: number, how: (waiter: Waiter) => void): void {
    const waiter = this.waiting.get(id);
    if (!waiter) {
      console.error(`core: reply to unknown request ${id}`);
      return;
    }
    this.waiting.delete(id);
    how(waiter);
  }

  /** Lists sessions and fills the open thread; only once both succeed do the reconnect waits start from 0.5 s again. */
  private async resync(link: Link): Promise<void> {
    try {
      await this.list();
    } catch (e) {
      console.error(`core: sessions.list after connect failed, dropping the connection: ${e}`);
      this.drop(link);
      return;
    }
    if (this.link === link) this.listed.set(true);
    this.forget();
    if (this.link === link) void this.listAutomations(link);
    if (this.current && !(await this.fill(this.current))) return;
    if (this.link === link) this.attempt = 0;
  }

  /** Core pushes automation changes but no first list, so each connection reads it once. */
  private async listAutomations(link: Link): Promise<void> {
    const pushes = this.automationPushes;
    try {
      const all = await this.call("automations.list");
      if (this.link !== link) return;
      if (this.automationPushes === pushes) this.automations.set(all);
      this.automationsError.set(null);
    } catch (e) {
      console.error(`core: automations.list after connect failed: ${e}`);
      if (this.link === link && this.automationPushes === pushes) this.automationsError.set(e instanceof Failed ? e.failure.message : String(e));
    }
  }

  /** Accepts a session snapshot if not deleted and strictly newer than any revision already confirmed on this connection. */
  private acceptSession(session: Session): boolean {
    if (this.deleted.has(session.id)) return false;
    const prev = this.confirmed.get(session.id);
    if (prev && session.rev <= prev.rev) return false;
    this.confirmed.set(session.id, session);
    return true;
  }

  /** Applies a single session update and publishes the confirmed list once this connection has synced. */
  private applySession(session: Session): void {
    if (!this.acceptSession(session)) return;
    if (this.synced) this.publish();
  }

  /** Publishes the confirmed list and lets go of the tables of slash commands only sessions gone from it named. */
  private publish(): void {
    this.sessions.set([...this.confirmed.values()]);
    this.keepTables(this.tables());
  }

  /** Merges every page of sessions from Core into `confirmed` and publishes it; list replies add or advance revisions and never remove sessions. */
  private async list(): Promise<void> {
    const link = this.link;
    let after: string | undefined;
    for (;;) {
      const page = await this.call("sessions.list", after === undefined ? { lean: true } : { after, lean: true });
      if (this.link !== link) return;
      for (const s of page.sessions) this.acceptSession(s);
      const last = page.sessions[page.sessions.length - 1];
      if (!page.more) break;
      if (!last) throw new Error("sessions.list said more after an empty page");
      after = last.id;
    }
    this.synced = true;
    this.publish();
  }

  /** Reads the thread after its last event until Core sends an empty page, one fill per thread at a time and one more waiting, until a thread is opened or left again; a view at its end that is far behind starts again from the newest page. False when it dropped the link. */
  private fill(view: ThreadView): Promise<boolean> {
    const key = `${view.session}/${view.thread}`;
    const opened = this.opened;
    if (!this.landing.has(key)) this.landing.set(key, deferred());
    const waiting = this.queued.get(key);
    if (waiting?.opened === opened) return waiting.run;
    const atEnd = () => !this.reading.has(key) && [...view.readers].every((at) => at());
    const run = (this.filling.get(key) ?? Promise.resolve(true)).then(async () => {
      if (this.queued.get(key)?.opened === opened) this.queued.delete(key);
      const from = view.last();
      /** The newest page was read here once; whether or not the view started again from it, the rest is read on page by page. */
      let jumped = false;
      for (;;) {
        if (this.opened !== opened) return true;
        const link = this.link;
        try {
          const last = view.last();
          const ended = view.thread === "main" ? (this.confirmed.get(view.session)?.ended ?? 0) : 0;
          const far: boolean = !jumped && from !== null && last !== null && Math.max(last, ended) - from > FAR && atEnd();
          jumped ||= far;
          const moves = view.moves;
          const page = checked(await this.call("thread.read", { session: view.session, thread: view.thread, after: far ? null : last }));
          const jump = far && page.length > 0 && page[0].seq > last! + 1;
          if (this.opened !== opened) return true;
          // A place asked for since stays, even one so near what is held that the list takes itself to be at its end.
          if (jump && (!atEnd() || (view.moves !== moves && view.asked !== null))) {
            this.land(key);
            continue;
          }
          if (page.length && ((!far && last !== null && page[0].seq !== last + 1) || !contiguous(page))) throw new Error(`a page after ${last} did not continue the thread`);
          if (jump) view.restart(page);
          const continuous = view.page(page);
          this.land(key);
          if (!page.length && continuous) {
            view.behind = false;
            return true;
          }
        } catch (e) {
          if (this.opened !== opened) {
            console.warn(`core: reading ${key} failed after it was left: ${e}`);
            return true;
          }
          if (e instanceof Failed && (e.failure.kind === "session_not_found" || e.failure.kind === "thread_not_found")) {
            console.warn(`core: reading ${key} failed: ${e.failure.kind}`);
            this.land(key);
            return true;
          }
          console.error(`core: reading ${key} failed, dropping the connection: ${e}`);
          if (link) this.drop(link);
          return false;
        }
      }
    });
    this.filling.set(key, run);
    this.queued.set(key, { opened, run });
    void run.then((ok) => {
      if (ok && this.filling.get(key) !== run) return;
      this.landing.get(key)?.settle(ok);
      this.landing.delete(key);
    });
    return run;
  }

  /** Lets those waiting for the read under way go on; the next ones wait for the next read. */
  private land(key: string): void {
    this.landing.get(key)?.settle(true);
    this.landing.set(key, deferred());
  }

  /** Closes a link; NSH's close rejects when the close handshake fails, and the read side ends the link either way. */
  private drop(link: Link): void {
    this.dropped.add(link);
    this.wakes.get(link)?.();
    Promise.resolve()
      .then(() => link.close())
      .catch((e) => console.warn(`core: closing the connection failed: ${e}`));
  }
}

function deferred(): { page: Promise<boolean>; settle: (ok: boolean) => void } {
  let settle!: (ok: boolean) => void;
  return { page: new Promise((done) => (settle = done)), settle };
}

async function readCore(): Promise<{ port: number; token: string }> {
  const file = `${homedir()}/.config/ely/core.json`;
  return JSON.parse(await readFile(file, "utf8")) as { port: number; token: string };
}

/** Reads the machine directory from this machine's Core (`GET /api/machines`). */
export async function localMachines(): Promise<Machine[]> {
  const core = await readCore();
  const res = await fetch(`http://127.0.0.1:${core.port}/api/machines`, {
    headers: { Authorization: `Bearer ${core.token}` },
  });
  if (!res.ok) throw new Error(`core: GET /api/machines returned ${res.status}`);
  return (await res.json()) as Machine[];
}

/** Dials one machine's tunnel on this machine's Core, reading core.json again on every attempt; refused when `login` names a Tailscale login other than the one in use. */
export function localDial(machineId: string, login: () => string | undefined = () => undefined): Dial {
  return async () => {
    const core = await readCore();
    return connect(`ws://127.0.0.1:${core.port}/api/m/${encodeURIComponent(machineId)}`, {
      headers: { Authorization: `Bearer ${core.token}`, "X-Ely-Login": encodeURIComponent(login() ?? "") },
    });
  };
}

/** Dials this machine's Core with the port and token it wrote to ~/.config/ely/core.json, read again on every attempt. */
export const local: Dial = localDial("local");
