import {
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  inputModality,
  platform,
  reduceMotion,
  Scroll,
  setAccessibilityFocus,
  signal,
  Text,
  token,
  untracked,
  View,
  windowSize,
  type AnimatedValue,
  type JSX,
  type PressEvent,
  type ScrollRef,
  type Signal,
  type ViewRef,
} from "nsh";
import { Menu, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import { PR_STATE_KEY } from "../panel/GitBar";
import { workerState } from "../panel/model";
import type { Session } from "../protocol/Session";
import type { DeleteTarget } from "../session/DeleteDialog";
import type { Update } from "../protocol/Update";
import { hairline, IconKey } from "../settings/controls";
import { jumps } from "../commands/jump";
import { escapeLayer } from "../ui/escape";
import { Highlight, type Spot } from "../ui/highlight";
import { ContextMenu, Icon, Input, MenuItem } from "../ui/kit";
import { Breath } from "../ui/running";
import { duration, fade, press, slide, tactile } from "../ui/motion";
import { dim, icon, space, type } from "../ui/tokens";
import { createPicked, PickedBar } from "./picked";
import { body, box, CTRL_H, FolderRow, line, lit, MachineRow, MoreRow, NeedsPill, R, ROW_H, SectionRow, small, wash, type Kind } from "./Rows";
import { Swipe } from "./Swipe";
import { SkippedNotice, type SkippedOn } from "./Notice";
import { ago, canCreate as canCreateOn, dayStarts, entering, hold, isSelected, keepRows, MORE_KEY, rowState, SECTION_KEY, sidebarRows, STATE_KEY, stateKey, rowFit, TITLE_MIN, treeLine, unread, type Held, type MachineSessions, type SidebarRow, type ThreadSelection, type TreeView } from "./model";

export type SessionTreeProps = {
  machines: () => readonly MachineSessions[];
  selected: () => ThreadSelection | null;
  /** Whether the selected session's row is lit; not while it is an automation's run, which the automations row stands for. */
  lit?: () => boolean;
  onSelect: (selection: ThreadSelection) => void;
  /** A new session: in the folder whose ＋ was pressed, else where the app starts drafts. */
  onNew: (at: { machine: string; dir: string } | null) => void;
  /** The New session shortcut's label, shown on the key. */
  newKey?: () => string | null;
  /** Desktop session delete trigger (hover or keyboard focus); opens confirmation in the caller. */
  onDelete?: (target: DeleteTarget) => void;
  /** Saves a session as Markdown; absent where the system has no way to. */
  onExport?: (target: { machine: string; session: Session }) => void;
  /** An export runs, and only one does at a time. */
  exporting?: () => boolean;
  /** Pins, renames or archives a session; a rejection shows Core's reason over the list. */
  onUpdate?: (target: { machine: string; session: string }, change: Omit<Update, "session">) => Promise<void>;
  /** How the sessions are grouped, and the key beside the search that turns it. */
  view?: { now: () => TreeView; set: (next: TreeView) => void };
  onSettings?: () => void;
  /** Settings is open over this sidebar: the tree locks and fades out with it. */
  settingsOpen?: () => boolean;
  settingsRef?: (ref: ViewRef) => void;
  /** Claims focus restoration when search closes via Escape while the tree is still parked under Settings' reduced-motion close fade. */
  deferFocus?: (fn: () => void) => boolean;
  chromeOpacity?: AnimatedValue;
  notice?: () => JSX.Element | null;
  /** The sessions each machine's Core could not open, counted over the list, with which they scroll. */
  skipped?: () => readonly SkippedOn[];
  /** Optional empty-state view shown inside the scrollable area when no rows are displayed and no search query is active. */
  emptyState?: () => JSX.Element | null;
  /** Hands the caller the search and rename the command palette runs. */
  controls?: (c: TreeControls) => void;
  /** The automations row under New session (PRD 自动化页). */
  automations?: { open: () => boolean; onOpen: () => void; unread: () => boolean; running: () => boolean; count: () => number };
  /** The machine card under the list. */
  footer?: () => JSX.Element | null;
  /** While true the first sessions show the digits that open them (`TreeControls.jumps`) where their rows end. */
  numbered?: () => boolean;
  /** A command of the user's has this digit, so it opens no session. */
  taken?: (n: number) => boolean;
  /** Runs of automations stay out of folder groups. */
  run?: (machine: string, session: Session) => boolean;
};

const MINUTE = 60_000;
/** The list looks again which rows are in view each time it scrolls past this much. */
const STEP = 8 * ROW_H;
/** The tree line's x: the folder chevron's middle. */
const STEM = space(2) + icon.box / 2;

function since(active: number, now: number): string {
  const was = ago(active, now);
  return was.key === "time.ago.now" ? t(was.key) : t(was.key, { n: was.n });
}

type ThreadProps = {
  selected: () => ThreadSelection | null;
  lit: () => boolean;
  onSelect: (selection: ThreadSelection) => void;
};

type Change = Omit<Update, "session">;
/** What the command palette runs in the sidebar: open the search, rename a row in place, pin or archive with errors shown over the list. */
export type TreeControls = {
  search: () => void;
  /** The list's first sessions from the top, which Ctrl/Cmd and a digit open. */
  jumps: () => ThreadSelection[];
  /** Whether the session's row is on the list now, and the list takes changes: renaming needs the row. */
  shows: (machine: string, session: string) => boolean;
  rename: (machine: string, session: string) => void;
  update: (target: { machine: string; session: string }, change: Change) => void;
};

function SessionRow(
  props: ThreadProps & {
    row: () => Kind<"session">;
    now: () => number;
    renaming: Signal<string | null>;
    /** The digit that opens this session, while the digits show. */
    digit: (own: string) => number | null;
    /** On a phone, the row whose keys a drag left bared. */
    swiped: Signal<string | null>;
    /** Whether the row is one of several picked, and what a press on it and its menu then do. */
    picked: (own: string) => boolean;
    onPick: (own: string, e: PressEvent) => boolean;
    pickedActions: () => { label: string; run: () => void }[];
    onDelete?: (target: DeleteTarget) => void;
    onExport?: (target: { machine: string; session: Session }) => void;
    exporting?: () => boolean;
    onUpdate?: (target: { machine: string; session: string }, change: Change) => void;
  },
) {
  const session = () => props.row().session;
  const machine = () => props.row().machine;
  const id = () => `${machine().id}:${session().id}`;
  const key = () => props.row().key;
  const online = () => machine().online;
  const chosen = computed(() => props.lit() && isSelected(props.selected(), machine().id, session().id, "main"));
  const state = () => rowState(session());
  /** What needs the user, which the row ends with ahead of how long ago it was active. */
  const flag = () => {
    const s = state();
    return s !== null && s in STATE_KEY ? t(STATE_KEY[s as keyof typeof STATE_KEY]) : null;
  };
  const stateText = () => t(stateKey(session()));
  const when = () => since(session().active, props.now());
  const digit = computed(() => props.digit(id()));
  const trail = () => (digit() !== null ? String(digit()) : (flag() ?? when()));
  const fresh = () => unread(session()) && !chosen();
  const near = signal(false);
  const inside = signal(false);
  const trashHover = signal(false);
  const canDelete = () => platform.desktop && Boolean(props.onDelete);
  const showDelete = () => canDelete() && online() && (near() || inside());
  const width = signal(0);
  const prText = () => (session().pr ? t("git.pr.number", { n: session().pr!.number }) : null);
  const fit = computed(() => rowFit(width(), { pr: prText(), pinned: Boolean(session().pinned), trail: trail() }));
  const picked = computed(() => props.picked(id()));
  const editing = computed(() => props.renaming() === key());
  const draft = signal("");
  const label = () => {
    const parts = [stateText(), session().title, when()];
    if (session().pinned) parts.push(t("tree.pinned"));
    const pr = session().pr;
    if (pr) parts.push(`${t("git.pr.number", { n: pr.number })} ${t(PR_STATE_KEY[pr.state])}`);
    if (fresh()) parts.push(t("tree.unread"));
    if (!online()) parts.push(t("conn.offline"));
    return parts.join(", ");
  };
  const target = () => ({ machine: machine().id, session: session().id });
  const update = (change: Change) => props.onUpdate?.(target(), change);
  const rename = () => props.renaming.set(key());
  effect(() => {
    if (editing()) untracked(() => draft.set(session().title));
  });
  const commit = () => {
    if (!editing()) return;
    props.renaming.set(null);
    const title = draft().trim();
    if (title && title !== session().title) update({ title });
  };
  effect(() => {
    if (editing()) escapeLayer({ close: () => props.renaming.set(null), text: true });
  });
  /** Each item does what its label says when it was read, whatever the session became since. */
  const actions = () => {
    const pinned = !session().pinned;
    const archived = !session().archived;
    return [
      { id: "pin", label: t(pinned ? "session.pin" : "session.unpin"), run: () => update({ pinned }) },
      { id: "rename", label: t("session.rename"), run: rename },
      { id: "archive", label: t(archived ? "session.archive" : "session.unarchive"), run: () => update({ archived }) },
      ...(props.onExport ? [{ id: "export", label: t("session.export"), off: props.exporting?.(), run: () => props.onExport?.({ machine: machine().id, session: session() }) }] : []),
      ...(canDelete() ? [{ id: "delete", label: t("session.delete"), run: () => props.onDelete?.({ machine: machine().id, session: session() }) }] : []),
    ];
  };
  const menus = () => online() && Boolean(props.onUpdate);
  const held = signal(false);
  const title = () =>
    editing() ? (
      <Input
        testID={`rename:${id()}`}
        autoFocus
        accessibilityLabel={t("session.rename.field")}
        value={draft()}
        onChange={(e) => draft.set(e.value)}
        onSubmit={commit}
        onBlur={() => props.renaming() === key() && props.renaming.set(null)}
        class="text-foreground"
        style={{ ...body, flex: 1, minWidth: 0, caretColor: token("ring") }}
      />
    ) : (
      <Text class={online() ? "text-foreground" : "text-muted-foreground"} style={{ ...body, flexShrink: 1, minWidth: 0, numberOfLines: 1, fontWeight: chosen() ? type.bodyStrong.weight : type.body.weight }}>
        {session().title}
      </Text>
    );
  const row = (
    <View
      onMouseEnter={() => near.set(true)}
      onMouseLeave={() => {
        near.set(false);
        trashHover.set(false);
      }}
      onFocusIn={() => inside.set(true)}
      onFocusOut={() => inside.set(false)}
      onContextMenu={
        desktopAvailable
          ? (e) => {
              if (!menus()) return;
              void Menu.popup((picked() ? props.pickedActions() : actions()).map((a) => ({ label: a.label, disabled: "off" in a && a.off === true, onSelect: a.run })), e.pagePosition);
            }
          : undefined
      }
      hoverStyle={online() && !picked() ? { backgroundColor: wash() } : undefined}
      style={{ ...line(ROW_H), ...(picked() ? { backgroundColor: lit() } : null), paddingHorizontal: 0, gap: 0, position: "relative", opacity: online() ? 1 : dim, ...tactile("background-color, opacity") }}
    >
      <View
        testID={`session:${id()}`}
        role="button"
        disabled={!online()}
        focusable={online() && !editing()}
        accessibilityLabel={label()}
        accessibilityState={{ disabled: !online(), selected: chosen() || picked() }}
        onPress={editing() ? undefined : (e) => props.swiped() !== null ? props.swiped.set(null) : !props.onPick(id(), e) && props.onSelect({ machine: machine().id, session: session().id, thread: "main" })}
        onLongPress={!desktopAvailable && menus() ? () => held.set(true) : undefined}
        activeStyle={online() ? { opacity: 0.78 } : undefined}
        focusVisibleStyle={{ backgroundColor: lit() }}
        onLayout={(e) => width.set(e.bounds.size.width)}
        style={{ ...line(ROW_H), flex: 1, minWidth: 0, ...tactile("background-color, opacity") }}
      >
        <View accessibilityElementsHidden={true} importantForAccessibility="no-hide-descendants" style={box}>
          {picked() ? (
            <View testID={`picked:${id()}`} class="text-foreground" style={box}>
              <Icon glyph="check" size="small" variant="current" label={null} />
            </View>
          ) : (
            <View style={{ marginLeft: space(2) }}>{online() && state() === "running" ? <Breath testID={`breath:${id()}`} /> : null}</View>
          )}
        </View>
        <View testID={`title:${id()}`} style={{ flex: 1, minWidth: TITLE_MIN, overflow: "hidden", flexDirection: "row", alignItems: "center", gap: space(1) }}>
          {title()}
          {fresh() && !editing() ? <View testID={`unread:${id()}`} class="bg-accent" style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0 }} /> : null}
        </View>
        {session().pr && !editing() && fit().pr ? (
          <Text
            testID={`pr:${id()}`}
            accessibilityElementsHidden={true}
            importantForAccessibility="no-hide-descendants"
            class={session().pr!.state === "open" || session().pr!.state === "merged" ? "text-accent" : "text-muted-foreground"}
            style={{ ...small, flexShrink: 0 }}
          >
            {prText()}
          </Text>
        ) : null}
        {session().pinned && !editing() && fit().pinned ? (
          <View testID={`pinned:${id()}`} accessibilityElementsHidden={true} importantForAccessibility="no-hide-descendants" style={{ ...box, flexShrink: 0 }}>
            <Icon glyph="pin" size="small" variant="muted" label={null} />
          </View>
        ) : null}
        <Text
          testID={`trail:${id()}`}
          class={flag() !== null || digit() !== null ? "text-foreground" : "text-muted-foreground"}
          style={{
            ...small,
            flexShrink: 1,
            minWidth: icon.box,
            textAlign: "right",
            numberOfLines: 1,
            fontWeight: type.small.weight,
            opacity: showDelete() || editing() ? 0 : 1,
            ...tactile("opacity"),
          }}
        >
          {trail()}
        </Text>
      </View>
      {canDelete() ? (
        <View
          testID={`session-delete:${id()}`}
          role="button"
          accessibilityLabel={t("session.delete")}
          accessibilityState={{ disabled: !online() }}
          disabled={!online()}
          focusable={online()}
          onMouseEnter={() => trashHover.set(true)}
          onMouseLeave={() => trashHover.set(false)}
          onPress={() => {
            if (!online()) return;
            props.onDelete?.({ machine: machine().id, session: session() });
          }}
          hoverStyle={online() ? { backgroundColor: `${token("destructive").slice(0, 7)}1F` } : undefined}
          activeStyle={online() ? press() : undefined}
          focusVisibleStyle={online() ? { backgroundColor: lit() } : undefined}
          class={trashHover() ? "text-destructive" : "text-muted-foreground"}
          style={{
            ...box,
            position: "absolute",
            right: space(2),
            top: (ROW_H - icon.box) / 2,
            borderRadius: R,
            opacity: showDelete() && !editing() ? 1 : 0,
            pointerEvents: showDelete() && !editing() ? "auto" : "none",
            ...tactile("background-color, opacity, transform"),
          }}
        >
          <Icon glyph="trash" size="small" variant="current" label={null} />
        </View>
      ) : null}
    </View>
  );
  if (desktopAvailable || !props.onUpdate) return row;
  return (
    <ContextMenu
      testID={`session-menu:${id()}`}
      disabled={!menus()}
      open={held()}
      onOpenChange={(e) => held.set(e.open)}
      trigger={
        <Swipe id={id()} own={key()} swiped={props.swiped} enabled={() => menus() && !editing() && !held()} actions={() => actions().filter((a) => a.id === "pin" || a.id === "archive")}>
          {row}
        </Swipe>
      }
      popupClass="bg-card"
      grabber
    >
      {actions().map((a) => (
        <MenuItem testID={`session-action:${a.id}`} onSelect={a.run} style={{ minHeight: CTRL_H, paddingHorizontal: space(4), justifyContent: "center" }} activeStyle={{ backgroundColor: lit() }}>
          <Text class="text-foreground" style={body}>
            {a.label}
          </Text>
        </MenuItem>
      ))}
    </ContextMenu>
  );
}

function WorkerRow(props: ThreadProps & { row: () => Kind<"worker"> }) {
  const role = () => props.row().role;
  const machine = () => props.row().machine;
  const session = () => props.row().session;
  const online = () => machine().online;
  const chosen = computed(() => props.lit() && isSelected(props.selected(), machine().id, session().id, role()));
  /** What it does now; an offline machine's Workers are not known to. */
  const state = () => workerState(session().workers?.find((w) => w.role.name === role()), online());
  const text = () => (
    <Text
      class={chosen() && online() ? "text-foreground" : "text-muted-foreground"}
      style={{ ...small, numberOfLines: 1, fontWeight: chosen() ? type.smallStrong.weight : type.small.weight }}
    >
      {role()}
    </Text>
  );
  return (
    <View
      testID={props.row().key}
      role="button"
      disabled={!online()}
      focusable={online()}
      accessibilityLabel={[role(), ...(state() ? [t(`panel.worker.${state()!}`)] : []), ...(online() ? [] : [t("conn.offline")])].join(", ")}
      accessibilityState={{ disabled: !online(), selected: chosen() }}
      onPress={() => props.onSelect({ machine: machine().id, session: session().id, thread: role() })}
      hoverStyle={{ backgroundColor: wash() }}
      activeStyle={online() ? { opacity: 0.78 } : undefined}
      focusVisibleStyle={{ backgroundColor: lit() }}
      style={{ ...line(ROW_H), paddingLeft: space(2) + icon.box + space(2) + space(3), opacity: online() ? 1 : dim, ...tactile("background-color, opacity") }}
    >
      <View testID={`worker-title:${machine().id}:${session().id}:${role()}`} style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
        {text()}
      </View>
      {state() === "running" ? <Breath testID={`worker-breath:${machine().id}:${session().id}:${role()}`} /> : null}
      {state() === "waiting" ? (
        <Text class="text-muted-foreground" style={{ ...small, flexShrink: 0, numberOfLines: 1 }}>
          {t("panel.worker.waiting")}
        </Text>
      ) : null}
    </View>
  );
}

/** The sidebar: New session and Search on top, the sessions of each machine by folder in between, Settings at the bottom; the selection's fill flows between rows. */
export function SessionTree(props: SessionTreeProps) {
  const collapsed = signal<ReadonlySet<string>>(new Set([SECTION_KEY.archived, SECTION_KEY.older, MORE_KEY]));
  const renaming = signal<string | null>(null);
  const updateError = signal<string | null>(null);
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), MINUTE);
  cleanup(() => clearInterval(tick));

  const query = signal("");
  const searching = signal(false);
  const fieldFocus = signal(false);
  /** Folders folded while a query is on: each search starts with every match in view. */
  const folded = signal<ReadonlySet<string>>(new Set());
  const shut = () => (query() ? folded : collapsed);

  const held = computed<Held | null>((prev) => hold(prev ?? null, props.machines(), props.selected(), props.run), { equals: (a, b) => a?.own === b?.own && a?.place === b?.place });
  const byTime = () => props.view?.now() === "time";
  const days = computed(() => (byTime() ? dayStarts(now()) : null), { equals: (a, b) => a?.[0] === b?.[0] });
  const model = computed(() => sidebarRows(props.machines(), props.selected(), shut()(), query(), ROW_H, props.run, held(), days()));
  const digits = computed(() => (props.numbered?.() ? new Map<string, number>(jumps(model().rows).flatMap((s, i) => (props.taken?.(i + 1) ? [] : [[`${s.machine}:${s.session}`, i + 1] as const]))) : null));
  /** Where each row starts in the list, and the rows the latest change brought. */
  const places = computed<{ at: ReadonlyMap<string, number>; added: ReadonlySet<string> }>((prev) => {
    const at = new Map<string, number>();
    const added = new Set<string>();
    for (const r of model().rows) {
      at.set(r.key, r.y - r.pad);
      if (prev && !prev.at.has(r.key)) added.add(r.key);
    }
    return { at, added };
  });
  const tall = () => {
    const last = model().rows.at(-1);
    return last ? last.y + ROW_H : 0;
  };
  const view = signal({ top: 0, height: untracked(windowSize).height }, { equals: (a, b) => a.top === b.top && a.height === b.height });
  /** How tall what scrolls above the rows is. */
  const lead = signal(0);
  const scrolled = signal(0);
  let list: ScrollRef | undefined;
  /** The sessions that need the user are all above the view. */
  const passed = computed(() => model().needs.n > 0 && scrolled() >= lead() + model().needs.end);
  /** The row that holds the keyboard focus stays while it is scrolled away, as one being renamed does. */
  const focused = signal<string | null>(null);
  /** The rows in view and a view's height either way. */
  const rowsShown = computed<SidebarRow[]>((prev) => {
    const { height } = view();
    const top = Math.min(view().top - lead(), tall() - height);
    const [low, high] = [top - height - ROW_H, top + 2 * height + STEP];
    const [focus, rename] = [focused(), renaming()];
    return keepRows(prev ?? [], model().rows.filter((r) => (r.y > low && r.y < high) || r.key === focus || r.key === rename));
  });
  const stems = computed(() => treeLine(model().rows, model().target), { equals: (a, b) => a.size === b.size && [...a].every(([key, last]) => b.get(key) === last) });
  const spot = computed<Spot | null>(
    () => {
      const { rows: all, target } = model();
      if (props.lit?.() === false) return null;
      const found = all.find((r) => r.key === target);
      return found ? { key: found.key, y: found.y, h: ROW_H } : null;
    },
    { equals: (a, b) => a?.key === b?.key && a?.y === b?.y },
  );

  const enters = entering(() => places().added);
  /** Calls `notice` once: each call makes the element anew. */
  const noticeRow = () => {
    const notice = emptyShown() ? null : props.notice?.();
    return notice ? <View style={{ paddingHorizontal: space(2), opacity: listShown }}>{notice}</View> : null;
  };

  const toggle = (key: string) => {
    if (locked()) return;
    const set = shut();
    const next = new Set(set());
    if (!next.delete(key)) next.add(key);
    set.set(next);
  };

  const locked = () => props.settingsOpen?.() ?? false;
  const settingsHover = signal(false);
  const settingsFocus = signal(false);
  effect(() => {
    if (locked()) {
      fieldFocus.set(false);
      settingsHover.set(false);
    }
  });

  let searchRow: ViewRef | undefined;
  let searchInput: ViewRef | undefined;
  const search = () => {
    if (locked()) return;
    if (searching()) return searchInput?.focus();
    folded.set(new Set());
    searching.set(true);
  };
  const restore = (refocus: boolean) => {
    query.set("");
    searching.set(false);
    fieldFocus.set(false);
    if (!refocus) return;
    const focusSearch = () => {
      if (!searchRow) return;
      searchRow.focus();
      setAccessibilityFocus(searchRow);
    };
    if (props.deferFocus?.(focusSearch)) return;
    focusSearch();
  };
  /** An open layer from any text field, and from its own field even under Settings opened after it. */
  effect(() => {
    if (searching()) escapeLayer({ close: () => restore(true), text: true, own: fieldFocus });
  });
  /** The New session row while the search holds the top, the search row and the list that reduced motion fades in where they land, and the search field's frame. */
  const newShown = createAnimatedValue(1);
  const searchShown = createAnimatedValue(1);
  const listShown = createAnimatedValue(1);
  const frame = createAnimatedValue(0);
  let started = false;
  effect(() => {
    const on = searching();
    untracked(() => {
      if (!started) return void (started = true);
      const enter = (value: AnimatedValue) => {
        value.set(0);
        void (reduceMotion() ? fade(value, 1) : slide(value, 1, duration("sheet")));
      };
      enter(searchShown);
      enter(listShown);
      if (on) {
        newShown.set(0);
        enter(frame);
      } else {
        frame.set(0);
        enter(newShown);
      }
    });
  });

  const canCreate = () => canCreateOn(props.machines());
  const hasSessions = computed(() => props.machines().some((m) => m.sessions.length > 0));
  const emptyShown = () => !hasSessions() && !query() && !!props.emptyState;
  const pick = (sel: ThreadSelection) => {
    if (!locked()) props.onSelect(sel);
  };
  const create = (at: { machine: string; dir: string } | null) => {
    if (!locked()) props.onNew(at);
  };
  const remove = props.onDelete
    ? (target: DeleteTarget) => {
        if (!locked()) props.onDelete?.(target);
      }
    : undefined;
  const update = props.onUpdate
    ? (target: { machine: string; session: string }, change: Change) => {
        if (locked()) return;
        updateError.set(null);
        props.onUpdate!(target, change).catch((e: unknown) => {
          console.error(`app: session.update failed for ${target.machine}:${target.session}: ${e}`);
          updateError.set(failureText(e));
        });
      }
    : undefined;
  props.controls?.({
    search,
    jumps: () => jumps(model().rows),
    shows: (machine, session) => !locked() && model().rows.some((r) => r.key === `session:${machine}:${session}`),
    rename: (machine, session) => renaming.set(`session:${machine}:${session}`),
    update: (target, change) => update?.(target, change),
  });
  const picked = createPicked({
    rows: () => model().rows,
    open: () => (props.selected() ? `${props.selected()!.machine}:${props.selected()!.session}` : null),
    locked,
    online: (id) => props.machines().some((m) => m.machine.id === id && m.machine.online),
    update: props.onUpdate,
    onError: (reason) => updateError.set(reason),
    onDelete: remove,
  });
  const swiped = signal<string | null>(null);
  effect(() => {
    const key = swiped();
    if (key !== null && !model().rows.some((r) => r.key === key)) swiped.set(null);
  });
  const threadProps = { selected: props.selected, lit: () => props.lit?.() ?? true, onSelect: pick };

  return (
    <View testID="session-tree" style={{ flex: 1, minHeight: 0, gap: space(2) }}>
      <View
        accessibilityElementsHidden={locked()}
        importantForAccessibility={locked() ? "no-hide-descendants" : "auto"}
        style={{ flex: 1, minHeight: 0, gap: space(2), opacity: props.chromeOpacity, ...(locked() ? { pointerEvents: "none" } : null) }}
      >
        <View>
        <View
          testID="new-session"
          role="button"
          accessibilityLabel={props.newKey?.() ? `${t("session.new")}, ${t("session.new.key", { key: props.newKey()! })}` : t("session.new")}
          accessibilityElementsHidden={searching()}
          importantForAccessibility={searching() ? "no-hide-descendants" : "auto"}
          disabled={!canCreate() || searching()}
          focusable={canCreate() && !searching()}
          onPress={() => create(null)}
          hoverStyle={canCreate() ? { backgroundColor: wash() } : undefined}
          activeStyle={canCreate() ? { backgroundColor: lit() } : undefined}
          focusVisibleStyle={{ backgroundColor: lit() }}
          style={{
            ...line(CTRL_H),
            ...(searching() ? { position: "absolute", top: 0, left: 0, right: 0, pointerEvents: "none" } : null),
            opacity: canCreate() ? newShown : newShown.interpolate({ inputRange: [0, 1], outputRange: [0, dim] }),
            ...tactile("background-color, opacity"),
          }}
        >
          <View testID="new-session-icon" class="text-foreground" style={box}>
            <Icon glyph="plus" size="small" variant="current" />
          </View>
          <Text testID="new-session-label" class="text-foreground" style={{ ...body, flexShrink: 0, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
            {t("session.new")}
          </Text>
          {props.newKey?.() ? (
            <Text testID="new-session-key" class="text-muted-foreground" style={{ ...small, fontFamily: token("font-mono"), flex: 1, minWidth: 0, numberOfLines: 1, textAlign: "right" }}>
              {props.newKey()}
            </Text>
          ) : null}
        </View>
        {props.automations ? (
          <View
            testID="automations"
            role="button"
            accessibilityLabel={[
              props.automations.unread() ? t("automations.unread", { title: t("automations.title") }) : t("automations.title"),
              t(props.automations.count() === 1 ? "automations.count.one" : "automations.count.other", { n: props.automations.count() }),
              ...(props.automations.running() ? [t("automations.running")] : []),
            ].join(", ")}
            accessibilityState={{ selected: props.automations.open() }}
            accessibilityElementsHidden={searching()}
            importantForAccessibility={searching() ? "no-hide-descendants" : "auto"}
            disabled={searching()}
            focusable={!searching()}
            onPress={props.automations.onOpen}
            hoverStyle={props.automations.open() ? undefined : { backgroundColor: wash() }}
            activeStyle={{ backgroundColor: lit() }}
            focusVisibleStyle={{ backgroundColor: lit() }}
            style={{
              ...line(CTRL_H),
              ...(searching() ? { position: "absolute", top: 0, left: 0, right: 0, pointerEvents: "none" } : null),
              ...(props.automations.open() ? { backgroundColor: lit() } : null),
              opacity: newShown,
              ...tactile("background-color"),
            }}
          >
            <View testID="automations-icon" class="text-foreground" style={box}>{props.automations.running() ? <Breath testID="automations-breath" /> : <Icon glyph="loop" size="small" variant="current" />}</View>
            <Text class="text-foreground" style={{ ...body, flex: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
              {t("automations.title")}
            </Text>
            {props.automations.unread() ? <View testID="automations-unread" class="bg-accent" style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0 }} /> : null}
          </View>
        ) : null}
        <View>
        <View
          ref={(r) => (searchRow = r)}
          testID="search"
          role={searching() ? undefined : "button"}
          accessibilityLabel={searching() ? undefined : t("tree.search")}
          focusable={!searching()}
          onPress={searching() ? undefined : search}
          hoverStyle={searching() ? undefined : { backgroundColor: wash() }}
          activeStyle={searching() ? undefined : { backgroundColor: lit() }}
          focusVisibleStyle={{ backgroundColor: lit() }}
          style={{ ...line(CTRL_H), ...(props.view && !searching() ? { paddingRight: space(10) } : null), opacity: searchShown, ...tactile("background-color") }}
        >
          <View
            testID="search-frame"
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderWidth: 1, borderRadius: R, borderColor: fieldFocus() ? token("ring") : hairline(), opacity: frame, pointerEvents: "none", ...tactile("border-color") }}
          />
          <View style={box}>
            <Icon glyph="search" size="small" variant="muted" />
          </View>
          {searching() ? (
            <Input
              ref={(r) => (searchInput = r)}
              testID="search-input"
              autoFocus
              accessibilityLabel={t("tree.search")}
              placeholder={t("tree.search")}
              value={query()}
              onChange={(e) => query.set(e.value)}
              onFocus={() => fieldFocus.set(true)}
              onBlur={() => {
                fieldFocus.set(false);
                if (!query()) restore(false);
              }}
              class="text-foreground"
              style={{ ...body, flex: 1, minWidth: 0, placeholderColor: token("muted-foreground"), caretColor: token("ring") }}
            />
          ) : (
            <Text class="text-muted-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight }}>
              {t("tree.search")}
            </Text>
          )}
        </View>
        {props.view && !searching() ? (
          <View style={{ position: "absolute", right: 0, top: (CTRL_H - space(8)) / 2, opacity: newShown }}>
            <IconKey testID="tree-view" glyph={byTime() ? "folder" : "menu"} label={t(byTime() ? "tree.view.folders" : "tree.view.time")} onPress={() => props.view!.set(byTime() ? "folders" : "time")} />
          </View>
        ) : null}
        </View>
      </View>
      {noticeRow()}
      {updateError() !== null ? (
        <View testID="tree-update-error" selectable style={{ paddingHorizontal: space(2) }}>
          <Text class="text-destructive" style={{ ...small, fontWeight: type.small.weight }}>
            {t("session.update.failed", { reason: updateError()! })}
          </Text>
        </View>
      ) : null}
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
      <Scroll
        ref={(r) => (list = r)}
        testID="session-list"
        keyboardShouldPersistTaps="handled"
        onLayout={(e) => view.set({ top: view().top, height: e.bounds.size.height })}
        onScroll={(e) => {
          if (e.offset.y !== scrolled()) swiped.set(null);
          scrolled.set(e.offset.y);
          view.set({ top: Math.floor(e.offset.y / STEP) * STEP, height: e.size.height });
        }}
        style={{ flex: 1, minHeight: 0, opacity: listShown }}
      >
        <View onLayout={(e) => lead.set(e.bounds.size.height)}>{!emptyShown() && props.skipped ? <SkippedNotice machines={props.skipped} /> : null}</View>
        <View testID="session-rows" style={{ height: tall() }}>
          <Highlight testID="session-highlight" target={spot} />
          <Each of={rowsShown()} key={(r) => r.key}>
            {(row) => {
              const { key, kind } = untracked(row);
              const enter = enters(key);
              const seen = createAnimatedValue(enter ? 0 : 1);
              if (enter) void (reduceMotion() ? fade(seen, 1) : slide(seen, 1, duration("sheet")));
              return (
                <View
                  onFocusIn={() => focused.set(key)}
                  onFocusOut={() => focused() === key && focused.set(null)}
                  style={{ position: "absolute", left: 0, right: 0, top: places().at.get(key) ?? 0, opacity: seen }}
                >
                  {stems().has(row().key) ? (
                    <View
                      testID={`stem:${row().key}`}
                      style={{ position: "absolute", left: STEM, top: 0, width: 1, height: stems().get(row().key) ? ROW_H / 2 : ROW_H, backgroundColor: hairline(), pointerEvents: "none" }}
                    />
                  ) : null}
                  {kind === "section" ? (
                    <SectionRow row={row as () => Kind<"section">} onToggle={toggle} />
                  ) : kind === "more" ? (
                    <MoreRow row={row as () => Kind<"more">} onToggle={toggle} />
                  ) : kind === "machine" ? (
                    <MachineRow row={row as () => Kind<"machine">} />
                  ) : kind === "folder" ? (
                    <FolderRow row={row as () => Kind<"folder">} onToggle={toggle} onNew={create} />
                  ) : kind === "session" ? (
                    <SessionRow {...threadProps} row={row as () => Kind<"session">} now={now} renaming={renaming} digit={(own) => digits()?.get(own) ?? null} swiped={swiped} picked={picked.has} onPick={(own, e) => desktopAvailable && picked.press(own, e)} pickedActions={picked.actions} onDelete={remove} onExport={props.onExport} exporting={props.exporting} onUpdate={update} />
                  ) : (
                    <WorkerRow {...threadProps} row={row as () => Kind<"worker">} />
                  )}
                </View>
              );
            }}
          </Each>
        </View>
        {emptyShown() ? props.emptyState!() : null}
        {emptyShown() && props.skipped ? <SkippedNotice machines={props.skipped} /> : null}
      </Scroll>
      {passed() ? <NeedsPill n={() => model().needs.n} onPress={() => list?.scrollTo({ y: lead(), animated: !reduceMotion() })} /> : null}
      </View>
      {picked.some() ? <PickedBar n={() => picked.list().length} busy={picked.busy} actions={picked.actions} onClear={picked.clear} /> : null}
      {props.footer?.()}
      </View>
      {props.onSettings ? (
        <View
          ref={props.settingsRef}
          testID="open-settings"
          role="button"
          accessibilityLabel={t("settings.title")}
          accessibilityState={{ selected: locked() }}
          focusable={true}
          onPress={props.onSettings}
          onMouseEnter={() => settingsHover.set(true)}
          onMouseLeave={() => settingsHover.set(false)}
          onFocus={() => settingsFocus.set(true)}
          onBlur={() => settingsFocus.set(false)}
          class="text-foreground"
          style={line(CTRL_H)}
        >
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              borderRadius: R,
              pointerEvents: "none",
              opacity: props.chromeOpacity,
              backgroundColor:
                settingsFocus() && inputModality() === "keyboard"
                  ? lit()
                  : settingsHover() && !locked()
                    ? wash()
                    : undefined,
              ...tactile("background-color"),
            }}
          />
          <View testID="open-settings-icon" class="text-foreground" style={{ ...box, opacity: props.chromeOpacity }}>
            <Icon glyph="settings" size="small" variant="current" />
          </View>
          <View testID="open-settings-title" style={{ flex: 1, minWidth: 0, opacity: props.chromeOpacity }}>
            <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight }}>
              {t("settings.title")}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
