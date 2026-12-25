import { computed, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { Choice } from "../protocol/Choice";
import type { ComposerProps } from "./Composer";
import { agentChoices, agentKey, DEFAULT_LEVEL, draftPermission, formatAgentChoice, modelChoicesForAgent, offersPlan, PERMISSIONS, pickAgent, pickLevel, spokenAgentChoice } from "./model";
import { Picker } from "./Picker";
import { Setup, SetupRow } from "./Setup";

/** What the composer lends its agent, model, level and permission setting. */
type Lent = {
  draftSending: () => boolean;
  canEditExistingConfig: () => boolean;
  /** Runs one change of the open session's settings under its lock. */
  change: (what: string, run: () => Promise<unknown> | void) => Promise<void>;
};

/** The agent, model, level and permission mode in force, and the one button that shows and sets them. */
export function agentSetup(props: ComposerProps, { draftSending, canEditExistingConfig, change }: Lent) {
  const choices = computed(() => agentChoices(props.agents()));
  const activeAgentChoices = computed(() => (props.locked() ? modelChoicesForAgent(props.agents(), props.agent()) : choices()));
  const resolvedAgent = () => {
    if (props.locked()) return props.agent();
    return pickAgent(choices(), props.agent(), props.model())?.agent ?? null;
  };
  const resolvedModel = () => {
    if (props.locked()) return props.model();
    return pickAgent(choices(), props.agent(), props.model())?.model ?? null;
  };
  const agentDisplay = () => {
    const a = resolvedAgent();
    if (!a) return "";
    return formatAgentChoice(a, resolvedModel(), props.agents());
  };
  const agentSpoken = () => {
    const a = resolvedAgent();
    return a ? spokenAgentChoice(a, resolvedModel(), props.agents()) : null;
  };
  const agentValue = () => {
    const a = resolvedAgent();
    return a ? agentKey(a, resolvedModel()) : null;
  };
  const availableLevels = computed<readonly Choice[]>(() => {
    const a = resolvedAgent();
    if (!a || !props.levels) return [];
    return props.levels(a, resolvedModel());
  });
  const resolvedLevel = () => {
    const cur = props.level?.(resolvedAgent(), resolvedModel()) ?? null;
    if (props.locked()) return cur;
    return pickLevel(availableLevels(), cur);
  };
  const showLevel = computed(() => {
    return availableLevels().length > 0 || (props.locked() && Boolean(resolvedLevel()));
  });
  const levelDisplay = () => {
    const cur = resolvedLevel();
    if (!cur) return "";
    const found = availableLevels().find((l) => l.id === cur);
    return found ? found.name || found.id : cur;
  };
  const levelItems = () => [
    { value: DEFAULT_LEVEL, label: t("composer.level.default") },
    ...availableLevels().map((l) => ({ value: l.id, label: l.name || l.id })),
  ];
  const mainCaps = () => {
    const id = props.locked() ? props.agent() : resolvedAgent();
    return props.agents().find((a) => a.decl.id === id)?.caps;
  };
  const permission = () => {
    const chosen = props.permission?.() ?? "auto";
    return props.locked() ? chosen : draftPermission(chosen, mainCaps());
  };
  const planOffered = () => offersPlan(mainCaps()) || permission() === "plan";
  const permissionItems = () => PERMISSIONS.filter((p) => p !== "plan" || planOffered()).map((p) => ({ value: p, label: t(`composer.permission.${p}`) }));
  const selectPermission = async (value: string) => {
    const next = PERMISSIONS.find((p) => p === value);
    if (!next || next === permission() || !props.onPermission) return;
    if (!props.locked()) {
      void props.onPermission(next);
      return;
    }
    if (!canEditExistingConfig()) return;
    await change("permission update", () => props.onPermission!(next));
  };

  const updateConfig = async (model: string | null, level: string | null) => {
    if (!canEditExistingConfig()) return;
    await change("config update", () => props.onConfig!(model, level));
  };

  const selectAgent = (encoded: string) => {
    const found = activeAgentChoices().find((c) => c.value === encoded);
    if (!found) return;
    if (props.locked()) {
      if (found.model === resolvedModel()) return;
      void updateConfig(found.model, null);
      return;
    }
    props.onAgent?.(found.agent, found.model);
  };

  const selectLevel = (val: string) => {
    const next = val === DEFAULT_LEVEL ? null : val;
    if (props.locked()) {
      if (next === resolvedLevel()) return;
      void updateConfig(resolvedModel(), next);
      return;
    }
    props.onLevel?.(next, resolvedAgent(), resolvedModel());
  };

  const agentLabel = () => t(props.locked() ? "composer.model" : "composer.agent");
  const canRecoverAgents = () => !props.locked() && Boolean(props.onRefreshAgents) && (props.canRecoverAgents ? props.canRecoverAgents() : true);
  const configOff = () => (props.locked() ? !canEditExistingConfig() : draftSending() || !props.online());
  const agentOff = () => configOff() || (activeAgentChoices().length === 0 && !canRecoverAgents());
  const levelOff = () => configOff() || (props.locked() && availableLevels().length === 0);
  const setupOff = () => agentOff() && (!showLevel() || levelOff()) && (!props.onPermission || configOff());
  /** The permission mode shows once it is not the default, as the button is all that tells it while the panel is closed. */
  const modeParts = () => (props.onPermission && permission() !== "auto" ? [t(`composer.permission.${permission()}`)] : []);
  const setupParts = (agent: string | null) => [agent || t("composer.agent.none"), showLevel() ? levelDisplay() : "", ...modeParts()].filter(Boolean);
  const setupRows = () => (
    <>
      <SetupRow label={agentLabel()}>
        <Picker
          testID="composer-agent"
          wraps
          label={agentLabel}
          display={agentDisplay}
          empty={() => t("composer.agent.none")}
          items={activeAgentChoices}
          spoken={agentSpoken}
          value={agentValue}
          disabled={agentOff}
          onSelect={selectAgent}
          onOpen={props.onRefresh}
          onEmptyPress={props.onRefreshAgents}
          canRecover={canRecoverAgents}
          resetKey={props.sessionKey}
          online={props.online}
        />
      </SetupRow>
      {showLevel() ? (
        <SetupRow label={t("composer.level")}>
          <Picker
            testID="composer-level"
            label={() => t("composer.level")}
            display={() => levelDisplay() || t("composer.level.default")}
            empty={() => t("composer.level")}
            items={levelItems}
            value={() => resolvedLevel() ?? DEFAULT_LEVEL}
            disabled={levelOff}
            onSelect={selectLevel}
            resetKey={props.sessionKey}
            online={props.online}
          />
        </SetupRow>
      ) : null}
      {props.onPermission ? (
        <SetupRow label={t("composer.permission")}>
          <Picker
            testID="composer-permission"
            label={() => t("composer.permission")}
            display={() => t(`composer.permission.${permission()}`)}
            empty={() => t("composer.permission")}
            items={permissionItems}
            value={permission}
            disabled={configOff}
            onSelect={(v) => void selectPermission(v)}
            resetKey={props.sessionKey}
            online={props.online}
          />
        </SetupRow>
      ) : null}
    </>
  );
  const button = (width: () => number): JSX.Element => (
    <Setup
      testID="composer-setup"
      label={agentLabel}
      shown={() => setupParts(agentDisplay()).join(" · ")}
      spoken={() => setupParts(agentSpoken()).join(", ")}
      muted={() => resolvedAgent() === null}
      disabled={setupOff}
      onOpen={props.onRefresh}
      width={width}
      resetKey={props.sessionKey}
      online={props.online}
    >
      {setupRows}
    </Setup>
  );
  return { resolvedAgent, resolvedModel, mainCaps, button };
}
