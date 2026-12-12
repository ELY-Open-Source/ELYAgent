import { computed, reduceMotion, Text, View, type JSX, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { titleShareId } from "../session/model";
import { IconButton, List, StatusDot } from "../ui/kit";
import { curve, duration } from "../ui/motion";
import { dim, icon, space, type } from "../ui/tokens";
import { formatProgress, isSelected, STATUS_KEY, statusVariant, treeRows, type MachineSessions, type ThreadSelection, type TreeRow } from "./model";

export type SessionTreeProps = {
  machines: () => readonly MachineSessions[];
  selected: () => ThreadSelection | null;
  onSelect: (selection: ThreadSelection) => void;
  onNew: () => void;
  onSettings?: () => void;
  settingsOpen?: () => boolean;
  settingsRef?: (ref: ViewRef) => void;
  /** Shared-bounds key currently flying into the conversation header, so the source title hides until it lands. */
  flying?: () => string | null;
  notice?: () => JSX.Element | null;
};

type RowProps = {
  row: () => TreeRow;
  multi: () => boolean;
  selected: () => ThreadSelection | null;
  flying?: () => string | null;
  onSelect: (selection: ThreadSelection) => void;
};

function SessionRow(props: RowProps) {
  const id = () => `${props.row().machine.id}:${props.row().session.id}`;
  const shareKey = () => titleShareId(props.row().machine.id, props.row().session.id, "main");
  const online = () => props.row().machine.online;
  const progress = () => formatProgress(props.row().session);
  const chosen = () => isSelected(props.selected(), props.row().machine.id, props.row().session.id, "main");
  const isChosen = computed(chosen);
  const hidden = () => props.flying?.() === shareKey();
  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
  const label = () => {
    const { machine, session } = props.row();
    const parts = [t(STATUS_KEY[session.status]), session.title];
    if (props.multi()) parts.push(machine.name);
    if (progress()) parts.push(progress()!);
    if (!machine.online) parts.push(t("conn.offline"));
    return parts.join(", ");
  };
  const select = () => {
    const { machine, session } = props.row();
    if (machine.online) props.onSelect({ machine: machine.id, session: session.id, thread: "main" });
  };
  return (
    <View
      testID={`session:${id()}`}
      role="button"
      disabled={!online()}
      focusable={online()}
      accessibilityLabel={label()}
      accessibilityState={{ disabled: !online(), selected: chosen() }}
      onPress={select}
      class={chosen() ? "bg-muted" : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: space(3),
        paddingVertical: space(3),
        gap: space(2),
        borderRadius: space(1),
        opacity: online() ? 1 : dim,
      }}
    >
      <View
        accessibilityElementsHidden={true}
        importantForAccessibility="no-hide-descendants"
        style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}
      >
        <View style={{ marginLeft: space(2) }}>
          <StatusDot label="" variant={statusVariant(props.row().session.status, online())} size="small" />
        </View>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          <View testID={`title:${id()}`} style={{ flex: 1, minWidth: 0, opacity: hidden() ? 0 : 1 }}>
            {isChosen() ? (
              <Text
                class={online() ? "text-foreground" : "text-muted-foreground"}
                style={{ numberOfLines: 1, fontSize: type.body.size, fontWeight: type.bodyStrong.weight }}
              >
                {props.row().session.title}
              </Text>
            ) : (
              <View sharedElement={reduceMotion() ? undefined : shareKey()} sharedTransition={transition()} style={{ overflow: "hidden" }}>
                <Text
                  class={online() ? "text-foreground" : "text-muted-foreground"}
                  style={{ numberOfLines: 1, fontSize: type.body.size, fontWeight: type.body.weight }}
                >
                  {props.row().session.title}
                </Text>
              </View>
            )}
          </View>
          <Text
            testID={`progress:${id()}`}
            class="text-muted-foreground"
            style={{ display: progress() ? "flex" : "none", flexShrink: 0, numberOfLines: 1, fontSize: type.small.size, fontWeight: type.small.weight }}
          >
            {progress() ?? ""}
          </Text>
        </View>
        <Text
          testID={`machine:${id()}`}
          class="text-muted-foreground"
          style={{ display: props.multi() ? "flex" : "none", numberOfLines: 1, fontSize: type.small.size, fontWeight: type.small.weight }}
        >
          {props.row().machine.name}
        </Text>
      </View>
    </View>
  );
}

function WorkerRow(props: RowProps) {
  const role = () => props.row().worker!;
  const shareKey = () => titleShareId(props.row().machine.id, props.row().session.id, role());
  const online = () => props.row().machine.online;
  const chosen = () => isSelected(props.selected(), props.row().machine.id, props.row().session.id, role());
  const isChosen = computed(chosen);
  const hidden = () => props.flying?.() === shareKey();
  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
  const select = () => {
    const { machine, session } = props.row();
    if (machine.online) props.onSelect({ machine: machine.id, session: session.id, thread: role() });
  };
  return (
    <View
      testID={`worker:${props.row().key}`}
      role="button"
      disabled={!online()}
      focusable={online()}
      accessibilityLabel={online() ? role() : `${role()}, ${t("conn.offline")}`}
      accessibilityState={{ disabled: !online(), selected: chosen() }}
      onPress={select}
      class={chosen() ? "bg-muted" : undefined}
      style={{
        paddingLeft: space(3) + icon.box + space(2),
        paddingRight: space(3),
        paddingVertical: space(2),
        borderRadius: space(1),
        opacity: online() ? 1 : dim,
      }}
    >
      <View testID={`worker-title:${props.row().key}`} style={{ opacity: hidden() ? 0 : 1 }}>
        {isChosen() ? (
          <Text
            class={online() ? "text-foreground" : "text-muted-foreground"}
            style={{ numberOfLines: 1, fontSize: type.small.size, fontWeight: type.smallStrong.weight }}
          >
            {role()}
          </Text>
        ) : (
          <View sharedElement={reduceMotion() ? undefined : shareKey()} sharedTransition={transition()} style={{ overflow: "hidden" }}>
            <Text
              class="text-muted-foreground"
              style={{ numberOfLines: 1, fontSize: type.small.size, fontWeight: type.small.weight }}
            >
              {role()}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

/** Fixed 2-level session tree (session -> Swarm workers) sorted by recent activity; rows are keyed so updates keep their nodes and focus. */
export function SessionTree(props: SessionTreeProps) {
  const canCreate = () => props.machines().some((m) => m.machine.online);
  const multi = () => props.machines().length > 1;
  const rows = () => treeRows(props.machines());
  return (
    <View testID="session-tree" class="flex-1" style={{ gap: space(3) }}>
      <View class="flex-row items-center justify-between" style={{ paddingHorizontal: space(1) }}>
        <IconButton
          testID="new-session"
          glyph="plus"
          variant="quiet"
          size="small"
          label={t("session.new")}
          disabled={!canCreate()}
          onPress={props.onNew}
        />
        {props.onSettings ? (
          <IconButton
            ref={props.settingsRef}
            testID="open-settings"
            glyph="settings"
            variant={props.settingsOpen?.() ? "primary" : "quiet"}
            size="small"
            label={t("settings.title")}
            onPress={props.onSettings}
          />
        ) : null}
      </View>
      {props.notice ? props.notice() : null}
      <List testID="session-list" class="flex-1" each={rows()} keyExtractor={(row) => row.key} contentStyle={{ gap: space(1) }}>
        {(row) => {
          const worker = computed(() => row().worker !== null);
          const rowProps = { row, multi, selected: props.selected, flying: props.flying, onSelect: props.onSelect };
          return <View>{worker() ? <WorkerRow {...rowProps} /> : <SessionRow {...rowProps} />}</View>;
        }}
      </List>
    </View>
  );
}
