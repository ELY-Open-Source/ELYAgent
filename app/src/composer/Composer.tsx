import { computed, effect, signal, View } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Status } from "../protocol/Status";
import type { Workflow } from "../protocol/Workflow";
import { Checkbox, IconButton, TextArea } from "../ui/kit";
import { space } from "../ui/tokens";
import { agentChoices, agentKey, canSend, formatAgentChoice, pickAgent, pickWorkflow, workflowChoices } from "./model";
import { Picker } from "./Picker";

export type ComposerProps = {
  /** Identifies which session or draft owns the current text, so switching sessions keeps drafts separate. */
  sessionKey: () => string;
  /** True on an existing session: agent/model, workflow and Swarm are fixed; Goal remains live. */
  locked: () => boolean;
  /** Running shows the Stop button beside Send; null in draft mode. */
  status: () => Status | null;
  goal: () => boolean;
  swarm: () => boolean;
  agent: () => string | null;
  model: () => string | null;
  workflow: () => string | null;
  agents: () => readonly AgentInfo[];
  workflows: () => readonly Workflow[];
  online: () => boolean;
  /** False when the caller cannot submit yet (e.g. draft before directory selection in T29); defaults to true. */
  canSubmit?: () => boolean;
  onSend: (text: string) => Promise<unknown>;
  onStop?: () => Promise<unknown>;
  onGoal: (on: boolean) => Promise<unknown> | void;
  onSwarm?: (on: boolean) => void;
  onAgent?: (agent: string, model: string | null) => void;
  onWorkflow?: (workflow: string) => void;
  /** Refreshes agent/workflow catalogs when a selector menu opens. */
  onRefresh?: () => void;
};

const PAD = space(6);

/** Message input with Send/Stop, in-place expanding agent/model or workflow menu, Goal, and Swarm. */
export function Composer(props: ComposerProps) {
  const drafts = new Map<string, string>();
  const text = signal("");
  const sending = signal<ReadonlySet<string>>(new Set());
  const stopping = signal<ReadonlySet<string>>(new Set());
  const pendingGoal = signal<ReadonlyMap<string, boolean>>(new Map());

  let activeKey = props.sessionKey();
  effect(() => {
    const next = props.sessionKey();
    if (next === activeKey) return;
    if (activeKey.startsWith("new:") && next.startsWith("new:")) drafts.delete(activeKey);
    activeKey = next;
    text.set(drafts.get(next) ?? "");
  });

  effect(() => {
    if (!props.online() && pendingGoal().size > 0) pendingGoal.set(new Map());
  });

  const choices = () => agentChoices(props.agents());
  const workflows = () => workflowChoices(props.workflows());

  const resolvedAgent = () => {
    if (props.locked()) return props.agent();
    return pickAgent(choices(), props.agent(), props.model())?.agent ?? null;
  };
  const resolvedModel = () => {
    if (props.locked()) return props.model();
    return pickAgent(choices(), props.agent(), props.model())?.model ?? null;
  };
  const resolvedWorkflow = () => {
    if (props.locked()) return props.workflow();
    return pickWorkflow(props.workflows(), props.workflow());
  };

  const agentDisplay = () => {
    const a = resolvedAgent();
    if (!a) return "";
    return formatAgentChoice(a, resolvedModel(), props.agents());
  };
  const agentValue = () => {
    const a = resolvedAgent();
    return a ? agentKey(a, resolvedModel()) : null;
  };

  const isSwarm = computed(() => props.swarm());
  const isSending = () => sending().has(props.sessionKey());
  const draftSending = () => !props.locked() && isSending();
  const isStopping = () => stopping().has(props.sessionKey());
  const goalPending = () => pendingGoal().has(props.sessionKey());
  const goalChecked = () => pendingGoal().get(props.sessionKey()) ?? props.goal();

  const sendable = () =>
    canSend({
      text: text(),
      online: props.online(),
      sending: isSending(),
      locked: props.locked(),
      swarm: props.swarm(),
      agent: resolvedAgent(),
      workflow: resolvedWorkflow(),
      ready: props.canSubmit ? props.canSubmit() : true,
    });

  const setKeyFlag = (sig: typeof sending, key: string, on: boolean) => {
    const next = new Set(sig());
    if (on) next.add(key);
    else next.delete(key);
    sig.set(next);
  };

  const onInput = (e: { value: string }) => {
    const key = props.sessionKey();
    drafts.set(key, e.value);
    text.set(e.value);
  };

  const submit = async () => {
    if (!sendable()) return;
    const key = props.sessionKey();
    const raw = text();
    setKeyFlag(sending, key, true);
    try {
      await props.onSend(raw);
      if (drafts.get(key) === raw) drafts.set(key, "");
      if (props.sessionKey() === key && text() === raw) text.set("");
    } catch (e) {
      console.error(`composer: send failed for ${key}: ${e}`);
    } finally {
      setKeyFlag(sending, key, false);
    }
  };

  const halt = async () => {
    if (!props.onStop || !props.online() || isStopping()) return;
    const key = props.sessionKey();
    setKeyFlag(stopping, key, true);
    try {
      await props.onStop();
    } catch (e) {
      console.error(`composer: stop failed for ${key}: ${e}`);
    } finally {
      setKeyFlag(stopping, key, false);
    }
  };

  const toggleGoal = async (e: { value: boolean }) => {
    if (!props.online() || goalPending() || draftSending()) return;
    const key = props.sessionKey();
    const nextMap = new Map(pendingGoal());
    nextMap.set(key, e.value);
    pendingGoal.set(nextMap);
    try {
      await props.onGoal(e.value);
    } catch (err) {
      console.error(`composer: goal toggle failed for ${key}: ${err}`);
    } finally {
      const done = new Map(pendingGoal());
      done.delete(key);
      pendingGoal.set(done);
    }
  };

  const toggleSwarm = (e: { value: boolean }) => {
    if (props.locked() || draftSending() || !props.online()) return;
    props.onSwarm?.(e.value);
    if (e.value && !props.workflow()) {
      const wf = pickWorkflow(props.workflows(), null);
      if (wf) props.onWorkflow?.(wf);
    }
  };

  const selectAgent = (encoded: string) => {
    const found = choices().find((c) => c.value === encoded);
    if (found) props.onAgent?.(found.agent, found.model);
  };

  const selectWorkflow = (name: string) => {
    props.onWorkflow?.(name);
  };

  return (
    <View testID="composer" class="bg-background" style={{ paddingHorizontal: PAD, paddingTop: space(3), paddingBottom: space(5), gap: space(3) }}>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <TextArea
            testID="composer-input"
            label={t("composer.input")}
            placeholder={t("composer.placeholder")}
            value={text()}
            variant="grow"
            disabled={!props.online() || draftSending()}
            onChange={onInput}
          />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingBottom: space(6) }}>
          <IconButton
            testID="composer-send"
            glyph="send"
            label={t("composer.send")}
            variant="primary"
            size="default"
            disabled={!sendable()}
            onPress={() => void submit()}
          />
          {props.status() === "running" ? (
            <IconButton
              testID="composer-stop"
              glyph="stop"
              label={t("composer.stop")}
              variant="outline"
              size="default"
              disabled={!props.online() || isStopping()}
              onPress={() => void halt()}
            />
          ) : null}
        </View>
      </View>
      <View testID="composer-controls" style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(5) }}>
        {isSwarm() ? (
          <Picker
            testID="composer-workflow"
            sharedId="composer-selector"
            label={() => t("composer.workflow")}
            display={() => resolvedWorkflow() ?? ""}
            empty={() => t("composer.workflow.none")}
            items={() => workflows().map((w) => ({ value: w.value, label: w.label }))}
            value={resolvedWorkflow}
            disabled={() => props.locked() || draftSending() || !props.online()}
            onSelect={selectWorkflow}
            onOpen={props.onRefresh}
          />
        ) : (
          <Picker
            testID="composer-agent"
            sharedId="composer-selector"
            label={() => t("composer.agent")}
            display={agentDisplay}
            empty={() => t("composer.agent.none")}
            items={() => choices().map((c) => ({ value: c.value, label: c.label, group: c.group }))}
            value={agentValue}
            disabled={() => props.locked() || draftSending() || !props.online()}
            onSelect={selectAgent}
            onOpen={props.onRefresh}
          />
        )}
        <Checkbox
          testID="composer-goal"
          label={t("composer.goal")}
          checked={goalChecked()}
          size="small"
          disabled={!props.online() || goalPending() || draftSending()}
          onChange={(e) => void toggleGoal(e)}
        />
        <Checkbox
          testID="composer-swarm"
          label={t("composer.swarm")}
          checked={props.swarm()}
          size="small"
          disabled={props.locked() || draftSending() || !props.online()}
          onChange={toggleSwarm}
        />
      </View>
    </View>
  );
}
