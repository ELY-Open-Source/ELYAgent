import { computed, platform, signal, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import { modelName, modelSpoken, pickLevel } from "../composer/model";
import { Picker, type PickerItem } from "../composer/Picker";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog } from "../protocol/Catalog";
import { Icon } from "../ui/kit";
import { tactile } from "../ui/motion";
import { dim, icon, radius, row, space, type } from "../ui/tokens";
import { configurable, hairline, InlineInput, rowFocus, rowHover } from "./controls";
import { DEFAULT_MODEL_VALUE, isValidSingleWord, selectableAgents, selectableModels, type RoleDraft } from "./workflows";

/** The menu value of the default level: no level is a blank, as levels are single words. */
const NO_LEVEL = " ";
const CELL_H = platform.desktop ? row.control : space(10);

type PickerCellProps = {
  testID: string;
  label: () => string;
  display: () => string;
  spoken?: () => string | null;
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
        backgroundColor: token("card"),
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
          wraps
          placement="bottom"
          label={props.label}
          display={props.display}
          spoken={props.spoken}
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

export type RoleEditorRowProps = {
  rowKey: number;
  narrow: () => boolean;
  row: () => RoleDraft | undefined;
  agents: () => readonly AgentInfo[];
  /** An agent's model catalog as the machine last gave it, for its models' names and levels. */
  catalog: (agent: string) => Catalog | null;
  busy: () => boolean;
  onRefreshAgents: () => void;
  onChange: (patch: Partial<Omit<RoleDraft, "key">>) => void;
  onRemove: () => void;
};

/** One editable Worker role row: name, inline Agent/Model/Level pickers, and remove action. */
export function RoleEditorRow(props: RoleEditorRowProps) {
  const rowTag = () => String(props.rowKey);
  const hovered = signal(false);
  const agentList = computed(() => selectableAgents(props.agents()));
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
  const catalog = () => (matchedAgent() ? props.catalog(matchedAgent()!) : null);
  const modelList = computed(() => {
    const id = matchedAgent();
    return id ? selectableModels(props.agents(), id) : [];
  });
  const modelItems = computed<PickerItem[]>(() => [
    { value: DEFAULT_MODEL_VALUE, label: t("workflows.role.model.default") },
    ...modelList().map((m) => ({ value: m, label: modelName(catalog(), m), spoken: modelSpoken(catalog(), m) })),
  ]);
  const matchedModel = computed(() => {
    const cur = props.row()?.model ?? "";
    if (!cur) return DEFAULT_MODEL_VALUE;
    return modelList().includes(cur) ? cur : null;
  });
  const modelDisplay = () => {
    const m = matchedModel();
    if (m === DEFAULT_MODEL_VALUE) return t("workflows.role.model.default");
    return m ? modelName(catalog(), m) : "";
  };
  /** Every level the agent's catalog lists, whichever model it was read for; the agent itself refuses one the role's model lacks. */
  const levelsOf = (agent: string) => (props.catalog(agent)?.levels ?? []).filter((l) => isValidSingleWord(l.id));
  const currentLevel = () => props.row()?.level ?? "";
  const levelItems = computed<PickerItem[]>(() => {
    const cur = currentLevel();
    const levels = matchedAgent() ? levelsOf(matchedAgent()!) : [];
    return [
      { value: NO_LEVEL, label: t("composer.level.default") },
      ...levels.map((l) => ({ value: l.id, label: l.name || l.id })),
      ...(cur && !pickLevel(levels, cur) ? [{ value: cur, label: cur }] : []),
    ];
  });
  const levelValue = () => currentLevel() || NO_LEVEL;
  const levelDisplay = () => levelItems().find((i) => i.value === levelValue())?.label ?? "";
  const agentPlaceholder = () => {
    if (agentItems().length > 0) return t("workflows.role.agent");
    return t("workflows.role.none_worker");
  };

  const roleCell = () => (
    <InlineInput
      testID={`workflow-role-name-${rowTag()}`}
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
      label={() => t("workflows.role.agent")}
      display={agentDisplay}
      empty={agentPlaceholder}
      items={agentItems}
      value={matchedAgent}
      disabled={() => props.busy() || agentItems().length === 0}
      canRefreshWhenEmpty={() => !props.busy()}
      onOpen={props.onRefreshAgents}
      onSelect={(val) => {
        if (val !== currentAgent()) props.onChange({ agent: val, model: "", level: pickLevel(levelsOf(val), currentLevel()) ?? "" });
      }}
    />
  );

  const modelCell = () => (
    <PickerCell
      testID={`workflow-role-model-${rowTag()}`}
      label={() => t("workflows.role.model")}
      display={modelDisplay}
      spoken={() => (matchedModel() && matchedModel() !== DEFAULT_MODEL_VALUE ? modelSpoken(catalog(), matchedModel()!) : null)}
      empty={() => t("workflows.role.model")}
      items={modelItems}
      value={matchedModel}
      disabled={() => props.busy() || matchedAgent() === null}
      onOpen={props.onRefreshAgents}
      onSelect={(val) => props.onChange({ model: val === DEFAULT_MODEL_VALUE ? "" : val })}
    />
  );

  const levelCell = () => (
    <PickerCell
      testID={`workflow-role-level-${rowTag()}`}
      label={() => t("workflows.role.level")}
      display={levelDisplay}
      spoken={levelDisplay}
      empty={() => t("workflows.role.level")}
      items={levelItems}
      value={levelValue}
      disabled={() => props.busy() || matchedAgent() === null}
      onOpen={props.onRefreshAgents}
      onSelect={(val) => props.onChange({ level: val === NO_LEVEL ? "" : val })}
    />
  );

  const removeSlot = (slotWidth: number) => (
    <View
      focusWithinStyle={{ opacity: 1 }}
      style={{ width: slotWidth, minHeight: CELL_H, alignItems: "center", justifyContent: "center", flexShrink: 0, opacity: hovered() ? 1 : 0, ...tactile("opacity") }}
    >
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
    </View>
  );

  return (
    <View onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
      {props.narrow() ? (
        <View testID={`workflow-role-${rowTag()}`} style={{ paddingHorizontal: space(4), paddingVertical: space(3), gap: space(2) }}>
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <View style={{ flex: 1, minWidth: 0 }}>{roleCell()}</View>
            <View style={{ width: 112, flexShrink: 0 }}>{levelCell()}</View>
            {configurable ? removeSlot(28) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <View style={{ flex: 1, minWidth: 0 }}>{agentCell()}</View>
            <View style={{ flex: 1.2, minWidth: 0 }}>{modelCell()}</View>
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
          {configurable ? removeSlot(space(8)) : null}
        </View>
      )}
    </View>
  );
}
