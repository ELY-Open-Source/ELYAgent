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
  type AnimatedValue,
  type JSX,
  type Signal,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import type { Session } from "../protocol/Session";
import { titleShareId } from "../session/model";
import { hairline } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { Highlight, type Spot } from "../ui/highlight";
import { Icon, Input, StatusDot } from "../ui/kit";
import { curve, duration, early, fade, land, late, press, shift, tactile } from "../ui/motion";
import { dim, icon, row as rows, space, type } from "../ui/tokens";
import { ago, formatProgress, isSelected, ROW, sidebarRows, STATUS_KEY, statusVariant, type MachineSessions, type SidebarRow, type ThreadSelection } from "./model";

export type SessionTreeProps = {
  machines: () => readonly MachineSessions[];
  selected: () => ThreadSelection | null;
  onSelect: (selection: ThreadSelection) => void;
  /** A new session: in the folder whose ＋ was pressed, else where the app starts drafts. */
  onNew: (at: { machine: string; dir: string } | null) => void;
  /** Desktop session delete trigger (hover or keyboard focus); opens confirmation in the caller. */
  onDelete?: (target: { machine: string; session: Session }) => void;
  onSettings?: () => void;
  settingsOpen?: () => boolean;
  /** True while phone Settings directory is being dragged away, revealing the underlying tree including its Settings label. */
  settingsRevealed?: () => boolean;
  settingsRef?: (ref: ViewRef) => void;
  /** Shared-element key handing the bottom Settings label to SettingsSidebar and back. */
  settingsShare?: string;
  settingsScale?: AnimatedValue;
  /** Claims focus restoration when search closes via Escape while the tree is still parked under Settings' reduced-motion close fade. */
  deferFocus?: (fn: () => void) => boolean;
  chromeOpacity?: AnimatedValue;
  /** Shared-bounds key currently flying into the conversation header, so the source title hides until it lands. */
  flying?: () => string | null;
  notice?: () => JSX.Element | null;
  /** Optional empty-state view shown inside the scrollable area when no rows are displayed and no search query is active. */
  emptyState?: () => JSX.Element | null;
};

type Kind<K extends SidebarRow["kind"]> = Extract<SidebarRow, { kind: K }>;
/** A drawn row: the model's, or one a change took out, kept where it was, out of the flow, while it fades. */
type Item = { row: SidebarRow; gone: boolean };

const R = space(1);
const MINUTE = 60_000;
const ROW_H = platform.desktop ? ROW : space(11);
const CTRL_H = platform.desktop ? rows.control : space(11);
const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;
const line = (height: number, pad = 0) =>
  ({ height, marginTop: pad, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(2), borderRadius: R }) as const;
/** A hovered row's fill: half the selection's, so a hovered row never reads as the selected one. */
const wash = () => `${token("muted").slice(0, 7)}80`;
const lit = () => token("muted");
const body = { fontSize: type.body.size, lineHeight: type.body.line } as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

function since(active: number, now: number): string {
  const was = ago(active, now);
  return was.key === "time.ago.now" ? t(was.key) : t(was.key, { n: was.n });
}

function MachineRow(props: { row: () => Kind<"machine"> }) {
  const machine = () => props.row().machine;
  return (
    <View
      testID={`machine:${machine().id}`}
      role="header"
      accessibilityLabel={machine().online ? machine().name : `${machine().name}, ${t("conn.offline")}`}
      style={{ ...line(ROW_H, props.row().pad), opacity: machine().online ? 1 : dim }}
    >
      <Text class="text-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
        {machine().name}
      </Text>
    </View>
  );
}

type FolderProps = {
  row: () => Kind<"folder">;
  near: Signal<string | null>;
  inside: Signal<string | null>;
  onToggle: (key: string) => void;
  onNew: (at: { machine: string; dir: string }) => void;
};

function FolderRow(props: FolderProps) {
  const key = () => props.row().key;
  const online = () => props.row().machine.online;
  const turn = createAnimatedValue(props.row().open ? 1 : 0);
  let ready = false;
  effect(() => {
    const to = props.row().open ? 1 : 0;
    untracked(() => {
      if (!ready || reduceMotion()) {
        turn.set(to);
        ready = true;
        return;
      }
      void land(turn, to);
    });
  });
  const plus = () => (platform.desktop ? props.near() === key() || props.inside() === key() : online());
  return (
    <View
      testID={key()}
      onMouseEnter={() => props.near.set(key())}
      onMouseLeave={() => props.near() === key() && props.near.set(null)}
      onFocusIn={() => props.inside.set(key())}
      onFocusOut={() => props.inside() === key() && props.inside.set(null)}
      hoverStyle={online() ? { backgroundColor: wash() } : undefined}
      style={{ ...line(ROW_H, props.row().pad), paddingHorizontal: 0, gap: 0, opacity: online() ? 1 : dim, ...tactile("background-color, opacity") }}
    >
      <View
        testID={`${key()}:toggle`}
        role="button"
        accessibilityLabel={props.row().label}
        accessibilityState={{ expanded: props.row().open, disabled: !online() }}
        disabled={!online()}
        focusable={online()}
        onPress={() => props.onToggle(key())}
        activeStyle={online() ? { opacity: 0.78 } : undefined}
        focusVisibleStyle={{ backgroundColor: lit() }}
        style={{ ...line(ROW_H), flex: 1, minWidth: 0, ...tactile("background-color, opacity") }}
      >
        <View style={{ ...box, rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }}>
          <Icon glyph="chevronDown" size="small" variant="muted" />
        </View>
        <Text class="text-muted-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
          {props.row().label}
        </Text>
      </View>
      <View
        testID={`${key()}:new`}
        role="button"
        accessibilityLabel={t("tree.folder.new", { folder: props.row().label })}
        disabled={!online()}
        focusable={online()}
        hitSlop={platform.desktop ? undefined : 10}
        onPress={() => props.onNew({ machine: props.row().machine.id, dir: props.row().dir })}
        activeStyle={online() ? press() : undefined}
        focusVisibleStyle={{ backgroundColor: lit() }}
        style={{ ...box, marginRight: space(2), borderRadius: R, opacity: plus() ? 1 : 0, ...tactile("background-color, opacity, transform") }}
      >
        <Icon glyph="plus" size="small" variant="muted" />
      </View>
    </View>
  );
}

type ThreadProps = {
  selected: () => ThreadSelection | null;
  flying?: () => string | null;
  onSelect: (selection: ThreadSelection) => void;
};

function SessionRow(
  props: ThreadProps & {
    row: () => Kind<"session">;
    now: () => number;
    near: Signal<string | null>;
    inside: Signal<string | null>;
    onDelete?: (target: { machine: string; session: Session }) => void;
  },
) {
  const session = () => props.row().session;
  const machine = () => props.row().machine;
  const id = () => `${machine().id}:${session().id}`;
  const key = () => props.row().key;
  const online = () => machine().online;
  const shareKey = () => titleShareId(machine().id, session().id, "main");
  const chosen = computed(() => isSelected(props.selected(), machine().id, session().id, "main"));
  const hidden = () => props.flying?.() === shareKey();
  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
  const trail = () => formatProgress(session()) ?? since(session().active, props.now());
  const trashHover = signal(false);
  const canDelete = () => platform.desktop && Boolean(props.onDelete);
  const showDelete = () => canDelete() && online() && (props.near() === key() || props.inside() === key());
  const label = () => {
    const parts = [t(STATUS_KEY[session().status]), session().title, trail()];
    if (!online()) parts.push(t("conn.offline"));
    return parts.join(", ");
  };
  const text = () => (
    <Text class={online() ? "text-foreground" : "text-muted-foreground"} style={{ ...body, numberOfLines: 1, fontWeight: chosen() ? type.bodyStrong.weight : type.body.weight }}>
      {session().title}
    </Text>
  );
  return (
    <View
      onMouseEnter={() => props.near.set(key())}
      onMouseLeave={() => {
        if (props.near() === key()) props.near.set(null);
        trashHover.set(false);
      }}
      onFocusIn={() => props.inside.set(key())}
      onFocusOut={() => props.inside() === key() && props.inside.set(null)}
      hoverStyle={online() ? { backgroundColor: wash() } : undefined}
      style={{ ...line(ROW_H), paddingHorizontal: 0, gap: 0, position: "relative", opacity: online() ? 1 : dim, ...tactile("background-color, opacity") }}
    >
      <View
        testID={`session:${id()}`}
        role="button"
        disabled={!online()}
        focusable={online()}
        accessibilityLabel={label()}
        accessibilityState={{ disabled: !online(), selected: chosen() }}
        onPress={() => props.onSelect({ machine: machine().id, session: session().id, thread: "main" })}
        activeStyle={online() ? { opacity: 0.78 } : undefined}
        focusVisibleStyle={{ backgroundColor: lit() }}
        style={{ ...line(ROW_H), flex: 1, minWidth: 0, ...tactile("background-color, opacity") }}
      >
        <View accessibilityElementsHidden={true} importantForAccessibility="no-hide-descendants" style={box}>
          <View style={{ marginLeft: space(2) }}>
            <StatusDot label="" variant={statusVariant(session().status, online())} size="small" />
          </View>
        </View>
        <View testID={`title:${id()}`} style={{ flex: 1, minWidth: 0, opacity: hidden() ? 0 : 1 }}>
          {chosen() ? (
            text()
          ) : (
            <View sharedElement={reduceMotion() ? undefined : shareKey()} sharedTransition={transition()} style={{ overflow: "hidden" }}>
              {text()}
            </View>
          )}
        </View>
        <Text
          testID={`trail:${id()}`}
          class="text-muted-foreground"
          style={{
            ...small,
            fontFamily: token("font-mono"),
            flexShrink: 0,
            minWidth: canDelete() ? icon.box : undefined,
            textAlign: canDelete() ? "right" : undefined,
            numberOfLines: 1,
            fontWeight: type.small.weight,
            opacity: showDelete() ? 0 : 1,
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
            opacity: showDelete() ? 1 : 0,
            pointerEvents: showDelete() ? "auto" : "none",
            ...tactile("background-color, opacity, transform"),
          }}
        >
          <Icon glyph="trash" size="small" variant="current" label={null} />
        </View>
      ) : null}
    </View>
  );
}

function WorkerRow(props: ThreadProps & { row: () => Kind<"worker"> }) {
  const role = () => props.row().role;
  const machine = () => props.row().machine;
  const session = () => props.row().session;
  const online = () => machine().online;
  const shareKey = () => titleShareId(machine().id, session().id, role());
  const chosen = computed(() => isSelected(props.selected(), machine().id, session().id, role()));
  const hidden = () => props.flying?.() === shareKey();
  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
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
      accessibilityLabel={online() ? role() : `${role()}, ${t("conn.offline")}`}
      accessibilityState={{ disabled: !online(), selected: chosen() }}
      onPress={() => props.onSelect({ machine: machine().id, session: session().id, thread: role() })}
      hoverStyle={{ backgroundColor: wash() }}
      activeStyle={online() ? { opacity: 0.78 } : undefined}
      focusVisibleStyle={{ backgroundColor: lit() }}
      style={{ ...line(ROW_H), paddingLeft: space(2) + icon.box + space(2) + space(3), opacity: online() ? 1 : dim, ...tactile("background-color, opacity") }}
    >
      <View testID={`worker-title:${machine().id}:${session().id}:${role()}`} style={{ flex: 1, minWidth: 0, opacity: hidden() ? 0 : 1 }}>
        {chosen() ? (
          text()
        ) : (
          <View sharedElement={reduceMotion() ? undefined : shareKey()} sharedTransition={transition()} style={{ overflow: "hidden" }}>
            {text()}
          </View>
        )}
      </View>
    </View>
  );
}

/** The sidebar: New session and Search on top, the sessions of each machine by folder in between, Settings at the bottom; the selection's fill flows between rows. */
export function SessionTree(props: SessionTreeProps) {
  const collapsed = signal<ReadonlySet<string>>(new Set());
  const near = signal<string | null>(null);
  const inside = signal<string | null>(null);
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), MINUTE);
  cleanup(() => clearInterval(tick));

  const query = signal("");
  const searching = signal(false);
  const fieldFocus = signal(false);
  /** Folders folded while a query is on: each search starts with every match in view. */
  const folded = signal<ReadonlySet<string>>(new Set());
  const shut = () => (query() ? folded : collapsed);

  const model = computed(() => sidebarRows(props.machines(), props.selected(), shut()(), query(), ROW_H));
  const spot = computed<Spot | null>(
    () => {
      const { rows: all, target } = model();
      const found = all.find((r) => r.key === target);
      return found ? { key: found.key, y: found.y, h: ROW_H } : null;
    },
    { equals: (a, b) => a?.key === b?.key && a?.y === b?.y },
  );

  const ended = new Set<SidebarRow>();
  const sweep = signal(0);
  const drawn = computed<readonly Item[]>((before) => {
    sweep();
    const rows = model().rows;
    const keep = new Set(rows.map((r) => r.key));
    const out = before ? before.filter((i) => !keep.has(i.row.key) && !ended.has(i.row)) : [];
    ended.clear();
    return [...out.map((i) => (i.gone ? i : { row: i.row, gone: true })), ...rows.map((row) => ({ row, gone: false }))];
  });
  const away = (row: SidebarRow) => {
    ended.add(row);
    sweep.set(sweep() + 1);
  };

  let tree: ViewRef | undefined;
  let shown = false;
  effect(() => {
    model();
    searching();
    untracked(() => {
      if (shown && !reduceMotion()) tree?.animateLayout(shift(duration("sheet")));
      shown = true;
    });
  });

  const toggle = (key: string) => {
    if (locked()) return;
    const set = shut();
    const next = new Set(set());
    if (!next.delete(key)) next.add(key);
    set.set(next);
  };

  const settingsOpen = () => props.settingsOpen?.() ?? false;
  const locked = () => Boolean(props.settingsShare && settingsOpen());
  const settingsHover = signal(false);
  const settingsFocus = signal(false);
  effect(() => {
    if (locked()) {
      fieldFocus.set(false);
      settingsHover.set(false);
    }
  });

  let searchRow: ViewRef | undefined;
  const search = () => {
    if (locked()) return;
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
      const ms = duration("sheet");
      if (reduceMotion()) {
        searchShown.set(0);
        listShown.set(0);
        void fade(searchShown, 1);
        void fade(listShown, 1);
        void fade(newShown, on ? 0 : 1);
        void fade(frame, on ? 1 : 0);
      } else {
        void (on ? early(newShown, ms) : late(newShown, ms));
        void (on ? late(frame, ms) : early(frame, ms));
      }
    });
  });

  const canCreate = () => props.machines().some((m) => m.machine.online);
  const hasSessions = computed(() => props.machines().some((m) => m.sessions.length > 0));
  const pick = (sel: ThreadSelection) => {
    if (!locked()) props.onSelect(sel);
  };
  const create = (at: { machine: string; dir: string } | null) => {
    if (!locked()) props.onNew(at);
  };
  const remove = props.onDelete
    ? (target: { machine: string; session: Session }) => {
        if (!locked()) props.onDelete?.(target);
      }
    : undefined;
  const threadProps = { selected: props.selected, flying: props.flying, onSelect: pick };

  return (
    <View testID="session-tree" style={{ flex: 1, minHeight: 0, gap: space(2) }}>
      <View
        ref={(r) => (tree = r)}
        accessibilityElementsHidden={locked()}
        importantForAccessibility={locked() ? "no-hide-descendants" : "auto"}
        style={{ flex: 1, minHeight: 0, gap: space(2), opacity: props.chromeOpacity, ...(locked() ? { pointerEvents: "none" } : null) }}
      >
        <View>
        <View
          testID="new-session"
          role="button"
          accessibilityLabel={t("session.new")}
          accessibilityElementsHidden={searching()}
          importantForAccessibility={searching() ? "no-hide-descendants" : "auto"}
          disabled={!canCreate() || searching()}
          focusable={canCreate() && !searching()}
          onPress={() => create(null)}
          class="text-foreground"
          hoverStyle={canCreate() ? { backgroundColor: wash() } : undefined}
          activeStyle={canCreate() ? { backgroundColor: lit() } : undefined}
          focusVisibleStyle={{ backgroundColor: lit() }}
          style={{
            ...line(CTRL_H),
            ...(searching() ? { position: "absolute", top: 0, left: 0, right: 0, pointerEvents: "none" } : null),
            opacity: canCreate() ? newShown : newShown.interpolate({ inputRange: [0, 1], outputRange: [0, dim] }),
            ...tactile("background-color"),
          }}
        >
          <View style={box}>
            <Icon glyph="plus" size="small" />
          </View>
          <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
            {t("session.new")}
          </Text>
        </View>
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
          style={{ ...line(CTRL_H), opacity: searchShown, ...tactile("background-color") }}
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
      </View>
      {props.notice?.() ? <View style={{ paddingHorizontal: space(2), opacity: listShown }}>{props.notice()}</View> : null}
      <Scroll testID="session-list" keyboardShouldPersistTaps="handled" style={{ flex: 1, minHeight: 0, opacity: listShown }}>
        <View testID="session-rows">
          <Highlight testID="session-highlight" target={spot} />
          <Each of={drawn()} key={(i) => i.row.key}>
            {(item) => {
              const seen = createAnimatedValue(shown ? 0 : 1);
              const show = () => (reduceMotion() ? fade(seen, 1) : late(seen, duration("sheet")));
              const hide = () => (reduceMotion() ? fade(seen, 0) : early(seen, duration("sheet")));
              if (shown) void show();
              let was = false;
              let at = untracked(() => item().row.y);
              effect(() => {
                const gone = item().gone;
                const y = item().row.y;
                untracked(() => {
                  const row = item().row;
                  if (gone) void hide().then((end) => end.finished && away(row));
                  else if (was) void show();
                  else if (y !== at && reduceMotion()) {
                    seen.set(0);
                    void show();
                  }
                  was = gone;
                  at = y;
                });
              });
              const row = () => item().row;
              const kind = untracked(() => row().kind);
              return (
                <View
                  accessibilityElementsHidden={item().gone}
                  importantForAccessibility={item().gone ? "no-hide-descendants" : "auto"}
                  style={
                    item().gone
                      ? { position: "absolute", left: 0, right: 0, top: row().y - row().pad, opacity: seen, pointerEvents: "none" }
                      : { opacity: seen }
                  }
                >
                  {kind === "machine" ? (
                    <MachineRow row={row as () => Kind<"machine">} />
                  ) : kind === "folder" ? (
                    <FolderRow row={row as () => Kind<"folder">} near={near} inside={inside} onToggle={toggle} onNew={create} />
                  ) : kind === "session" ? (
                    <SessionRow {...threadProps} row={row as () => Kind<"session">} now={now} near={near} inside={inside} onDelete={remove} />
                  ) : (
                    <WorkerRow {...threadProps} row={row as () => Kind<"worker">} />
                  )}
                </View>
              );
            }}
          </Each>
        </View>
        {!hasSessions() && !query() && props.emptyState ? props.emptyState() : null}
      </Scroll>
      </View>
      {props.onSettings ? (
        <View
          ref={props.settingsRef}
          testID="open-settings"
          role="button"
          accessibilityLabel={t("settings.title")}
          accessibilityState={{ selected: settingsOpen() }}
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
                settingsOpen() && !props.settingsShare
                  ? lit()
                  : settingsFocus() && inputModality() === "keyboard"
                    ? lit()
                    : settingsHover() && !settingsOpen()
                      ? wash()
                      : undefined,
              ...tactile("background-color"),
            }}
          />
          <View style={{ ...box, opacity: props.chromeOpacity }}>
            <Icon glyph="settings" size="small" />
          </View>
          <View
            testID="open-settings-title"
            style={{ flex: 1, minWidth: 0, opacity: props.settingsShare && reduceMotion() ? props.chromeOpacity : 1 }}
          >
            {props.settingsShare && !reduceMotion() ? (
              settingsOpen() ? (
                props.settingsRevealed?.() ? (
                  <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight, opacity: props.chromeOpacity }}>
                    {t("settings.title")}
                  </Text>
                ) : null
              ) : (
                <View
                  sharedElement={props.settingsShare}
                  sharedTransition={curve(duration("sheet"))}
                  style={{ overflow: "hidden" }}
                >
                  <View style={props.settingsScale ? { transformOrigin: "left center", scale: props.settingsScale } : undefined}>
                    <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight }}>
                      {t("settings.title")}
                    </Text>
                  </View>
                </View>
              )
            ) : (
              <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight }}>
                {t("settings.title")}
              </Text>
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}
