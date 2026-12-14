import { computed, platform, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import { Picker, type PickerItem } from "../composer/Picker";
import type { AgentInfo } from "../protocol/AgentInfo";
import { Icon } from "../ui/kit";
import { dim, icon, radius, row, space, type } from "../ui/tokens";
import { hairline, InlineInput, rowFocus, rowHover, SettingsSeam } from "./controls";
import { DEFAULT_MODEL_VALUE, MAIN_ROLE, selectableAgents, selectableModels, type RoleDraft } from "./workflows";

const CELL_H = platform.desktop ? row.control : space(10);

type PickerCellProps = {
  testID: string;
  sharedId: string;
  label: () => string;
  display: () => string;
  empty: () => string;
  items: () => readonly PickerItem[];
  value: () => string | null;
  disabled: () => boolean;
  canRefreshWhenEmpty?: () => boolean;
  onSelect: (value: string) => void;
  onOpen: () => void;
};

function PickerCell(props: PickerCellProps) {
  const emptyRefresh = computed(() => Boolean(props.canRefreshWhenEmpty?.()) && props.items().length === 0);
  return (
    <View
      onFocusIn={props.onOpen}
      onTouchStartCapture={props.onOpen}
      onMouseUp={props.onOpen}
      style={{
        minHeight: CELL_H,
        justifyContent: "center",
        paddingLeft: space(3),
        paddingRight: space(1),
        borderRadius: radius.control,
        backgroundColor: token("background"),
        borderWidth: 1,
        borderColor: hairline(),
        opacity: props.disabled() && !emptyRefresh() ? dim : 1,
        minWidth: 0,
      }}
    >
      {emptyRefresh() ? (
        <View
          testID={props.testID}
          role="button"
          focusable
          accessibilityLabel={props.label()}
          hoverStyle={{ backgroundColor: rowHover() }}
          focusVisibleStyle={{ backgroundColor: rowFocus() }}
          onPress={props.onOpen}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space(1),
            minHeight: space(8),
            marginLeft: -space(2),
            paddingHorizontal: space(2),
            borderRadius: radius.control,
            opacity: dim,
          }}
        >
          <Text
            class="text-muted-foreground"
            style={{
              flexShrink: 1,
              minWidth: 0,
              fontSize: type.small.size,
              lineHeight: type.small.line,
              fontWeight: type.smallStrong.weight,
              numberOfLines: 1,
            }}
          >
            {props.empty()}
          </Text>
          <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
            <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
          </View>
        </View>
      ) : (
        <Picker
          testID={props.testID}
          sharedId={props.sharedId}
          placement="bottom"
          label={props.label}
          display={props.display}
          empty={props.empty}
          items={props.items}
          value={props.value}
          disabled={props.disabled}
          onSelect={props.onSelect}
          onOpen={props.onOpen}
        />
      )}
    </View>
  );
}

/** Single shared column header row for Workflow roles on desktop widths. */
export function RoleColumnHeader(props: { withActionSpacer: boolean }) {
  return (
    <View>
      <SettingsSeam />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(4), paddingVertical: space(2) }}>
        <Text class="text-muted-foreground" style={{ flex: 1.1, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
          {t("workflows.role.name")}
        </Text>
        <Text class="text-muted-foreground" style={{ flex: 1.2, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
          {t("workflows.role.agent")}
        </Text>
        <Text class="text-muted-foreground" style={{ flex: 1.5, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
          {t("workflows.role.model")}
        </Text>
        <Text class="text-muted-foreground" style={{ flex: 0.85, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
          {t("workflows.role.level")}
        </Text>
        {props.withActionSpacer ? <View style={{ width: space(8), flexShrink: 0 }} /> : null}
      </View>
    </View>
  );
}

export type RoleEditorRowProps = {
  rowKey: number;
  narrow: () => boolean;
  row: () => RoleDraft | undefined;
  agents: () => readonly AgentInfo[];
  busy: () => boolean;
  onRefreshAgents: () => void;
  onChange: (patch: Partial<Omit<RoleDraft, "key">>) => void;
  onRemove: () => void;
};

/** One editable workflow role row: static mono `main` or Worker name, inline Agent/Model pickers, level, and remove action. */
export function RoleEditorRow(props: RoleEditorRowProps) {
  const isMain = computed(() => props.row()?.locked ?? false);
  const rowTag = () => (isMain() ? MAIN_ROLE : String(props.rowKey));
  const agentList = computed(() => selectableAgents(props.agents(), isMain()));
  const agentItems = computed<PickerItem[]>(() =>
    agentList().map((a) => ({ value: a.decl.id, label: a.decl.name })),
  );
  const currentAgent = () => props.row()?.agent ?? "";
  const matchedAgent = computed(() => {
    const id = currentAgent();
    return agentList().some((a) => a.decl.id === id) ? id : null;
  });
  const agentDisplay = () => {
    const id = matchedAgent();
    return id ? (agentList().find((a) => a.decl.id === id)?.decl.name ?? id) : "";
  };
  const modelList = computed(() => {
    const id = matchedAgent();
    return id ? selectableModels(props.agents(), id) : [];
  });
  const modelItems = computed<PickerItem[]>(() => [
    { value: DEFAULT_MODEL_VALUE, label: t("workflows.role.model.default") },
    ...modelList().map((m) => ({ value: m, label: m })),
  ]);
  const matchedModel = computed(() => {
    const cur = props.row()?.model ?? "";
    if (!cur) return DEFAULT_MODEL_VALUE;
    return modelList().includes(cur) ? cur : null;
  });
  const modelDisplay = () => {
    const m = matchedModel();
    if (m === DEFAULT_MODEL_VALUE) return t("workflows.role.model.default");
    return m ?? "";
  };
  const agentPlaceholder = () => {
    if (agentItems().length > 0) return t("workflows.role.agent");
    return isMain() ? t("workflows.role.none_agent") : t("workflows.role.none_worker");
  };

  const roleCell = () =>
    isMain() ? (
      <View style={{ minHeight: CELL_H, justifyContent: "center", paddingHorizontal: props.narrow() ? 0 : space(3) }}>
        <Text
          testID="workflow-role-name-main"
          class="text-foreground font-mono"
          style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight, numberOfLines: 1 }}
        >
          {MAIN_ROLE}
        </Text>
      </View>
    ) : (
      <InlineInput
        testID={`workflow-role-name-${rowTag()}`}
        insideCard
        mono
        accessibilityLabel={t("workflows.role.name")}
        placeholder={t("workflows.role.name.placeholder")}
        value={() => props.row()?.name ?? ""}
        disabled={props.busy()}
        onChange={(name) => props.onChange({ name })}
      />
    );

  const agentCell = () => (
    <PickerCell
      testID={`workflow-role-agent-${rowTag()}`}
      sharedId={`wf-agent-${rowTag()}`}
      label={() => t("workflows.role.agent")}
      display={agentDisplay}
      empty={agentPlaceholder}
      items={agentItems}
      value={matchedAgent}
      disabled={() => props.busy() || agentItems().length === 0}
      canRefreshWhenEmpty={() => !props.busy()}
      onOpen={props.onRefreshAgents}
      onSelect={(val) => {
        const prev = currentAgent();
        props.onChange(val === prev ? { agent: val } : { agent: val, model: "" });
      }}
    />
  );

  const modelCell = () => (
    <PickerCell
      testID={`workflow-role-model-${rowTag()}`}
      sharedId={`wf-model-${rowTag()}`}
      label={() => t("workflows.role.model")}
      display={modelDisplay}
      empty={() => t("workflows.role.model")}
      items={modelItems}
      value={matchedModel}
      disabled={() => props.busy() || matchedAgent() === null}
      onOpen={props.onRefreshAgents}
      onSelect={(val) => props.onChange({ model: val === DEFAULT_MODEL_VALUE ? "" : val })}
    />
  );

  const levelCell = () => (
    <InlineInput
      testID={`workflow-role-level-${rowTag()}`}
      insideCard
      mono
      accessibilityLabel={t("workflows.role.level")}
      placeholder={t("workflows.role.level.placeholder")}
      value={() => props.row()?.level ?? ""}
      disabled={props.busy()}
      onChange={(level) => props.onChange({ level })}
    />
  );

  const removeSlot = (slotWidth: number) => (
    <View style={{ width: slotWidth, minHeight: CELL_H, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      {isMain() ? null : (
        <View
          testID={`workflow-role-remove-${props.rowKey}`}
          role="button"
          focusable={!props.busy()}
          disabled={props.busy()}
          hitSlop={platform.desktop ? undefined : 6}
          accessibilityLabel={t("workflows.role.remove")}
          accessibilityState={{ disabled: props.busy() }}
          hoverStyle={props.busy() ? undefined : { backgroundColor: rowHover() }}
          activeStyle={props.busy() ? undefined : { opacity: 0.65 }}
          focusVisibleStyle={{ backgroundColor: rowFocus() }}
          onPress={() => {
            if (!props.busy()) props.onRemove();
          }}
          style={{
            width: Math.min(slotWidth, space(7)),
            height: space(7),
            borderRadius: space(1),
            alignItems: "center",
            justifyContent: "center",
            opacity: props.busy() ? dim : 1,
          }}
        >
          <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
            <Icon glyph="close" size="small" variant="muted" label={null} />
          </View>
        </View>
      )}
    </View>
  );

  const cellLabel = (text: string) => (
    <Text
      class="text-muted-foreground"
      style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}
    >
      {text}
    </Text>
  );

  return (
    <View>
      <SettingsSeam />
      {props.narrow() ? (
        <View testID={`workflow-role-${rowTag()}`} style={{ paddingHorizontal: space(4), paddingVertical: space(3), gap: space(2) }}>
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
              {cellLabel(t("workflows.role.name"))}
              {roleCell()}
            </View>
            <View style={{ width: 112, flexShrink: 0, gap: space(1) }}>
              {cellLabel(t("workflows.role.level"))}
              {levelCell()}
            </View>
            {removeSlot(28)}
          </View>
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
              {cellLabel(t("workflows.role.agent"))}
              {agentCell()}
            </View>
            <View style={{ flex: 1.2, minWidth: 0, gap: space(1) }}>
              {cellLabel(t("workflows.role.model"))}
              {modelCell()}
            </View>
          </View>
        </View>
      ) : (
        <View
          testID={`workflow-role-${rowTag()}`}
          style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(4), paddingVertical: space(2) }}
        >
          <View style={{ flex: 1.1, minWidth: 0 }}>{roleCell()}</View>
          <View style={{ flex: 1.2, minWidth: 0 }}>{agentCell()}</View>
          <View style={{ flex: 1.5, minWidth: 0 }}>{modelCell()}</View>
          <View style={{ flex: 0.85, minWidth: 0 }}>{levelCell()}</View>
          {removeSlot(space(8))}
        </View>
      )}
    </View>
  );
}
