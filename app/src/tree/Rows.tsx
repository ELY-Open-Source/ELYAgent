import { createAnimatedValue, platform, signal, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import { hairline } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, NUDGE, press, rise, tactile } from "../ui/motion";
import { dim, icon, row as rows, space, type } from "../ui/tokens";
import { MORE_KEY, ROW, type SidebarRow } from "./model";

export type Kind<K extends SidebarRow["kind"]> = Extract<SidebarRow, { kind: K }>;

export const R = space(1);
export const ROW_H = platform.desktop ? ROW : space(11);
export const CTRL_H = platform.desktop ? rows.control : space(11);
export const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;
export const line = (height: number, pad = 0) =>
  ({ height, marginTop: pad, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(2), borderRadius: R }) as const;
/** A hovered row's fill: half the selection's, so a hovered row never reads as the selected one. */
export const wash = () => `${token("muted").slice(0, 7)}80`;
export const lit = () => token("muted");
export const body = { fontSize: type.body.size, lineHeight: type.body.line } as const;
export const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

export function MachineRow(props: { row: () => Kind<"machine"> }) {
  const machine = () => props.row().machine;
  return (
    <View
      testID={`machine:${machine().id}`}
      role="header"
      accessibilityLabel={machine().online ? machine().name : `${machine().name}, ${t("conn.offline")}`}
      style={{ ...line(ROW_H, props.row().pad), opacity: machine().online ? 1 : dim }}
    >
      <Text class="text-foreground" style={{ ...body, flex: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
        {machine().name}
      </Text>
    </View>
  );
}

const SECTION_LABEL = { inbox: "tree.inbox", running: "sidebar.running", today: "tree.time.today", yesterday: "tree.time.yesterday", week: "tree.time.week", older: "tree.time.older", archived: "tree.archived" } as const;

/** The head of a section; one that folds shows and hides its sessions, Needs attention those past its first few. */
export function SectionRow(props: { row: () => Kind<"section">; onToggle: (key: string) => void }) {
  const label = () => t(SECTION_LABEL[props.row().section]);
  const folds = () => props.row().folds;
  return (
    <View
      testID={props.row().key}
      role={folds() ? "button" : "header"}
      accessibilityLabel={label()}
      accessibilityState={folds() ? { expanded: props.row().open } : undefined}
      focusable={folds()}
      onPress={folds() ? () => props.onToggle(props.row().section === "inbox" ? MORE_KEY : props.row().key) : undefined}
      hoverStyle={folds() ? { backgroundColor: wash() } : undefined}
      activeStyle={folds() ? { opacity: 0.78 } : undefined}
      focusVisibleStyle={{ backgroundColor: lit() }}
      style={{ ...line(ROW_H, props.row().pad), ...tactile("background-color, opacity") }}
    >
      <View style={{ ...box, rotate: folds() && !props.row().open ? "-90deg" : "0deg", opacity: folds() ? 1 : 0 }}>
        <Icon glyph="chevronDown" size="small" variant="muted" />
      </View>
      <Text class="text-muted-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
        {label()}
      </Text>
    </View>
  );
}

/** Stands for the sessions Needs attention holds past its first few; a press lists them. */
export function MoreRow(props: { row: () => Kind<"more">; onToggle: (key: string) => void }) {
  return (
    <View
      testID={MORE_KEY}
      role="button"
      accessibilityLabel={t("sidebar.more", { n: props.row().n })}
      focusable
      onPress={() => props.onToggle(MORE_KEY)}
      hoverStyle={{ backgroundColor: wash() }}
      activeStyle={{ opacity: 0.78 }}
      focusVisibleStyle={{ backgroundColor: lit() }}
      style={{ ...line(ROW_H), ...tactile("background-color, opacity") }}
    >
      <View style={box} />
      <Text class="text-muted-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1 }}>
        {t("sidebar.more", { n: props.row().n })}
      </Text>
    </View>
  );
}

/** How many sessions need the user, over the list's top once their section has scrolled away; a press goes back to them. */
export function NeedsPill(props: { n: () => number; onPress: () => void }) {
  const shown = createAnimatedValue(0);
  const offset = createAnimatedValue(-NUDGE);
  void rise(shown, offset, duration("indicator"));
  const label = () => t(props.n() === 1 ? "sidebar.needs_count.one" : "sidebar.needs_count.other", { n: props.n() });
  return (
    <View style={{ position: "absolute", top: space(1), left: 0, right: 0, alignItems: "center", opacity: shown, translate: [0, offset], pointerEvents: "box-none" }}>
      <View
        testID="needs-pill"
        role="button"
        accessibilityLabel={label()}
        focusable
        onPress={props.onPress}
        hitSlop={platform.desktop ? undefined : 8}
        class="bg-card"
        hoverStyle={{ backgroundColor: lit() }}
        activeStyle={press()}
        focusVisibleStyle={{ borderColor: token("ring") }}
        style={{ flexDirection: "row", alignItems: "center", gap: space(1), maxWidth: "100%", height: ROW, paddingHorizontal: space(3), borderWidth: 1, borderColor: hairline(), borderRadius: ROW / 2, ...tactile("background-color, opacity, transform") }}
      >
        <Icon glyph="chevronUp" size="small" variant="muted" label={null} />
        <Text class="text-foreground" style={{ ...small, flexShrink: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
          {label()}
        </Text>
      </View>
    </View>
  );
}

type FolderProps = {
  row: () => Kind<"folder">;
  onToggle: (key: string) => void;
  onNew: (at: { machine: string; dir: string }) => void;
};

export function FolderRow(props: FolderProps) {
  const key = () => props.row().key;
  const online = () => props.row().machine.online;
  const near = signal(false);
  const inside = signal(false);
  const plus = () => (platform.desktop ? near() || inside() : online());
  return (
    <View
      testID={key()}
      onMouseEnter={() => near.set(true)}
      onMouseLeave={() => near.set(false)}
      onFocusIn={() => inside.set(true)}
      onFocusOut={() => inside.set(false)}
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
        <View style={{ ...box, rotate: props.row().open ? "0deg" : "-90deg" }}>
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
