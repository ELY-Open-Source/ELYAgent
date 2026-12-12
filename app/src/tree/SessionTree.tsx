import {
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  reduceMotion,
  Scroll,
  signal,
  Text,
  token,
  untracked,
  View,
  type JSX,
  type Signal,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import { titleShareId } from "../session/model";
import { Highlight, type Spot } from "../ui/highlight";
import { Icon, StatusDot } from "../ui/kit";
import { curve, duration, early, late, shift, slide } from "../ui/motion";
import { dim, icon, row as rows, space, type } from "../ui/tokens";
import { ago, formatProgress, isSelected, ROW, sidebarRows, STATUS_KEY, statusVariant, type MachineSessions, type SidebarRow, type ThreadSelection } from "./model";

export type SessionTreeProps = {
  machines: () => readonly MachineSessions[];
  selected: () => ThreadSelection | null;
  onSelect: (selection: ThreadSelection) => void;
  /** A new session: in the folder whose ＋ was pressed, else where the app starts drafts. */
  onNew: (at: { machine: string; dir: string } | null) => void;
  onSettings?: () => void;
  settingsOpen?: () => boolean;
  settingsRef?: (ref: ViewRef) => void;
  /** Shared-bounds key currently flying into the conversation header, so the source title hides until it lands. */
  flying?: () => string | null;
  notice?: () => JSX.Element | null;
};

type Kind<K extends SidebarRow["kind"]> = Extract<SidebarRow, { kind: K }>;
/** A drawn row: the model's, or one a change took out, kept where it was, out of the flow, while it fades. */
type Item = { row: SidebarRow; gone: boolean };

const R = space(1);
const MINUTE = 60_000;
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
      style={{ ...line(ROW, props.row().pad), opacity: machine().online ? 1 : dim }}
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
  effect(() => {
    const to = props.row().open ? 1 : 0;
    untracked(() => (reduceMotion() ? turn.set(to) : void slide(turn, to, duration("sheet"))));
  });
  const plus = () => props.near() === key() || props.inside() === key();
  return (
    <View
      testID={key()}
      onMouseEnter={() => props.near.set(key())}
      onMouseLeave={() => props.near() === key() && props.near.set(null)}
      onFocusIn={() => props.inside.set(key())}
      onFocusOut={() => props.inside() === key() && props.inside.set(null)}
      hoverStyle={online() ? { backgroundColor: wash() } : undefined}
      style={{ ...line(ROW, props.row().pad), paddingHorizontal: 0, gap: 0, opacity: online() ? 1 : dim }}
    >
      <View
        testID={`${key()}:toggle`}
        role="button"
        accessibilityLabel={props.row().label}
        accessibilityState={{ expanded: props.row().open, disabled: !online() }}
        disabled={!online()}
        focusable={online()}
        onPress={() => props.onToggle(key())}
        focusVisibleStyle={{ backgroundColor: lit() }}
        style={{ ...line(ROW), flex: 1, minWidth: 0 }}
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
        onPress={() => props.onNew({ machine: props.row().machine.id, dir: props.row().dir })}
        focusVisibleStyle={{ backgroundColor: lit() }}
        style={{ ...box, marginRight: space(2), borderRadius: R, opacity: plus() ? 1 : 0 }}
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

function SessionRow(props: ThreadProps & { row: () => Kind<"session">; now: () => number }) {
  const session = () => props.row().session;
  const machine = () => props.row().machine;
  const id = () => `${machine().id}:${session().id}`;
  const online = () => machine().online;
  const shareKey = () => titleShareId(machine().id, session().id, "main");
  const chosen = computed(() => isSelected(props.selected(), machine().id, session().id, "main"));
  const hidden = () => props.flying?.() === shareKey();
  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
  const trail = () => formatProgress(session()) ?? since(session().active, props.now());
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
      testID={`session:${id()}`}
      role="button"
      disabled={!online()}
      focusable={online()}
      accessibilityLabel={label()}
      accessibilityState={{ disabled: !online(), selected: chosen() }}
      onPress={() => props.onSelect({ machine: machine().id, session: session().id, thread: "main" })}
      hoverStyle={{ backgroundColor: wash() }}
      focusVisibleStyle={{ backgroundColor: lit() }}
      style={{ ...line(ROW), opacity: online() ? 1 : dim }}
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
      <Text testID={`trail:${id()}`} class="text-muted-foreground" style={{ ...small, flexShrink: 0, numberOfLines: 1, fontWeight: type.small.weight }}>
        {trail()}
      </Text>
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
      focusVisibleStyle={{ backgroundColor: lit() }}
      style={{ ...line(ROW), paddingLeft: space(2) + icon.box + space(2) + space(3), opacity: online() ? 1 : dim }}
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

  const model = computed(() => sidebarRows(props.machines(), props.selected(), collapsed()));
  const spot = computed<Spot | null>(
    () => {
      const { rows: all, target } = model();
      const found = all.find((r) => r.key === target);
      return found ? { key: found.key, y: found.y, h: ROW } : null;
    },
    { equals: (a, b) => a?.key === b?.key && a?.y === b?.y },
  );

  const ended = new Set<SidebarRow>();
  const sweep = signal(0);
  const drawn = computed<readonly Item[]>((before) => {
    sweep();
    const rows = model().rows;
    const keep = new Set(rows.map((r) => r.key));
    const out = before && !untracked(reduceMotion) ? before.filter((i) => !keep.has(i.row.key) && !ended.has(i.row)) : [];
    ended.clear();
    return [...out.map((i) => (i.gone ? i : { row: i.row, gone: true })), ...rows.map((row) => ({ row, gone: false }))];
  });
  const away = (row: SidebarRow) => {
    ended.add(row);
    sweep.set(sweep() + 1);
  };

  let list: ViewRef | undefined;
  let shown = false;
  effect(() => {
    model();
    untracked(() => {
      if (shown && !reduceMotion()) list?.animateLayout(shift(duration("sheet")));
      shown = true;
    });
  });

  const toggle = (key: string) => {
    const next = new Set(collapsed());
    if (!next.delete(key)) next.add(key);
    collapsed.set(next);
  };

  const canCreate = () => props.machines().some((m) => m.machine.online);
  const settingsOpen = () => props.settingsOpen?.() ?? false;
  const threadProps = { selected: props.selected, flying: props.flying, onSelect: props.onSelect };

  return (
    <View testID="session-tree" style={{ flex: 1, minHeight: 0, gap: space(2) }}>
      <View>
        <View
          testID="new-session"
          role="button"
          accessibilityLabel={t("session.new")}
          disabled={!canCreate()}
          focusable={canCreate()}
          onPress={() => props.onNew(null)}
          class="text-foreground"
          hoverStyle={{ backgroundColor: wash() }}
          focusVisibleStyle={{ backgroundColor: lit() }}
          style={{ ...line(rows.control), opacity: canCreate() ? 1 : dim }}
        >
          <View style={box}>
            <Icon glyph="plus" size="small" />
          </View>
          <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
            {t("session.new")}
          </Text>
        </View>
        <View testID="search" style={line(rows.control)}>
          <View style={box}>
            <Icon glyph="search" size="small" variant="muted" />
          </View>
          <Text class="text-muted-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight }}>
            {t("tree.search")}
          </Text>
        </View>
      </View>
      {props.notice?.() ? <View style={{ paddingHorizontal: space(2) }}>{props.notice()}</View> : null}
      <Scroll testID="session-list" style={{ flex: 1, minHeight: 0 }}>
        <View ref={(r) => (list = r)} testID="session-rows">
          <Highlight testID="session-highlight" target={spot} />
          <Each of={drawn()} key={(i) => i.row.key}>
            {(item) => {
              const fresh = shown && !reduceMotion();
              const fade = createAnimatedValue(fresh ? 0 : 1);
              if (fresh) void late(fade, duration("sheet"));
              let was = false;
              effect(() => {
                const gone = item().gone;
                untracked(() => {
                  const row = item().row;
                  if (gone) void early(fade, duration("sheet")).then((end) => end.finished && away(row));
                  else if (was) void late(fade, duration("sheet"));
                  was = gone;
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
                      ? { position: "absolute", left: 0, right: 0, top: row().y - row().pad, opacity: fade, pointerEvents: "none" }
                      : { opacity: fade }
                  }
                >
                  {kind === "machine" ? (
                    <MachineRow row={row as () => Kind<"machine">} />
                  ) : kind === "folder" ? (
                    <FolderRow row={row as () => Kind<"folder">} near={near} inside={inside} onToggle={toggle} onNew={props.onNew} />
                  ) : kind === "session" ? (
                    <SessionRow {...threadProps} row={row as () => Kind<"session">} now={now} />
                  ) : (
                    <WorkerRow {...threadProps} row={row as () => Kind<"worker">} />
                  )}
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>
      {props.onSettings ? (
        <View
          ref={props.settingsRef}
          testID="open-settings"
          role="button"
          accessibilityLabel={t("settings.title")}
          accessibilityState={{ selected: settingsOpen() }}
          focusable={true}
          onPress={props.onSettings}
          class={settingsOpen() ? "bg-muted text-foreground" : "text-foreground"}
          hoverStyle={settingsOpen() ? undefined : { backgroundColor: wash() }}
          focusVisibleStyle={{ backgroundColor: lit() }}
          style={line(rows.control)}
        >
          <View style={box}>
            <Icon glyph="settings" size="small" />
          </View>
          <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.body.weight }}>
            {t("settings.title")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
