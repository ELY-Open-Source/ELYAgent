import { computed, platform, signal, Text, token, untracked, View, type AnimatedValue } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog } from "../protocol/Catalog";
import { Spinner } from "../ui/kit";
import { space, type } from "../ui/tokens";
import { agentModels, isValidModelId, type AgentErrorDisplay } from "./agents";
import { ActionKey, InlineInput, ToggleSwitch } from "./controls";

export function renderAgentError(err: AgentErrorDisplay): string {
  return err.raw ? `${t(err.key)}: ${err.raw}` : t(err.key);
}

export type AgentModelsDrawerProps = {
  id: string;
  info: () => AgentInfo | undefined;
  catalog: () => Catalog | undefined;
  isExpanded: () => boolean;
  drawerOpacity: AnimatedValue;
  loadingCatalog: () => boolean;
  catalogError: () => AgentErrorDisplay | null;
  busy: () => boolean;
  onLoadCatalog: () => void;
  onModel: (model: string, on: boolean) => void;
  onEnableAll: (modelIds: string[]) => void;
  onAddModel: (model: string) => Promise<boolean>;
};

/** Expandable per-agent model list: catalog refresh, switches, one-click enable all, and manual model input. */
export function AgentModelsDrawer(props: AgentModelsDrawerProps) {
  const manualInput = signal("");
  const localError = signal<AgentErrorDisplay | null>(null);

  const models = computed(() => {
    const cur = props.info();
    return cur ? agentModels(cur, props.catalog()) : [];
  });
  const hasModels = computed(() => models().length > 0);
  const disabledModelIds = computed(() => models().filter((m) => !m.enabled && isValidModelId(m.id)).map((m) => m.id));
  const modelError = () => localError() ?? props.catalogError();

  const submitManual = async () => {
    if (props.busy()) return;
    const raw = manualInput().trim();
    if (!isValidModelId(raw)) {
      localError.set({ key: "agents.error.invalid", raw: null });
      return;
    }
    localError.set(null);
    const ok = await props.onAddModel(raw);
    if (ok && manualInput().trim() === raw) manualInput.set("");
  };

  return (
    <View
      testID={`agent-models-${props.id}`}
      accessibilityElementsHidden={!props.isExpanded()}
      importantForAccessibility={props.isExpanded() ? "yes" : "no-hide-descendants"}
      style={{
        marginLeft: space(6),
        marginRight: space(4),
        marginBottom: space(3),
        paddingLeft: space(3),
        borderLeftWidth: 2,
        borderLeftColor: token("accent"),
        gap: platform.desktop ? space(2) : space(3),
        opacity: props.drawerOpacity,
        pointerEvents: props.isExpanded() ? "auto" : "none",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        <ActionKey
          testID={`agent-load-models-${props.id}`}
          label={t(props.loadingCatalog() ? "agents.models.loading" : props.catalog() !== undefined ? "agents.models.refresh" : "agents.models.load")}
          variant="subtle"
          icon="loop"
          insideCard
          disabled={props.loadingCatalog() || !props.isExpanded()}
          onPress={props.onLoadCatalog}
        />
      </View>

      {modelError() !== null ? (
        <Text
          testID={`agent-models-error-${props.id}`}
          class="text-destructive"
          style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
        >
          {renderAgentError(modelError()!)}
        </Text>
      ) : null}

      {!hasModels() ? (
        props.loadingCatalog() ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
            <Spinner size="small" label="" />
            <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
              {t("agents.models.auto_hint")}
            </Text>
          </View>
        ) : (
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
            {t("agents.models.empty")}
          </Text>
        )
      ) : (
        <View style={{ gap: platform.desktop ? space(1) : space(2) }}>
          <Each of={models()} key={(m) => m.id}>
            {(model) => (
              <View
                style={{
                  minHeight: platform.desktop ? space(8) : space(11),
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space(3),
                }}
              >
                <Text
                  class={model().enabled ? "text-foreground" : "text-muted-foreground"}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: type.body.size,
                    lineHeight: type.body.line,
                    fontWeight: model().enabled ? type.bodyStrong.weight : type.body.weight,
                    numberOfLines: 1,
                  }}
                >
                  {model().name}
                </Text>
                <ToggleSwitch
                  testID={`agent-model-${props.id}-${untracked(model).id}`}
                  accessibilityLabel={model().name}
                  checked={() => model().enabled}
                  disabled={() => props.busy() || !props.isExpanded()}
                  onChange={(on) => props.onModel(untracked(model).id, on)}
                />
              </View>
            )}
          </Each>
        </View>
      )}

      {disabledModelIds().length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          <ActionKey
            testID={`agent-enable-all-${props.id}`}
            label={t("agents.models.enable_all")}
            variant="subtle"
            insideCard
            disabled={props.busy() || !props.isExpanded()}
            onPress={() => props.onEnableAll(disabledModelIds())}
          />
        </View>
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), maxWidth: space(100) }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <InlineInput
            testID={`agent-manual-model-${props.id}`}
            insideCard
            disabled={props.busy() || !props.isExpanded()}
            accessibilityLabel={t("agents.models.add_placeholder")}
            placeholder={t("agents.models.add_placeholder")}
            value={manualInput}
            onChange={(v) => {
              manualInput.set(v);
              if (localError() !== null) localError.set(null);
            }}
            onSubmit={() => void submitManual()}
          />
        </View>
        <ActionKey
          testID={`agent-add-model-${props.id}`}
          label={t("agents.models.add")}
          variant="subtle"
          insideCard
          disabled={props.busy() || !props.isExpanded()}
          onPress={() => void submitManual()}
        />
      </View>
    </View>
  );
}
