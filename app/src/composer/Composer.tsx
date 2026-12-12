import { cleanup, computed, effect, platform, setAccessibilityFocus, signal, Text, token, View, type InputRef, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Status } from "../protocol/Status";
import type { Workflow } from "../protocol/Workflow";
import { Checkbox, Icon, Input } from "../ui/kit";
import { content, lines, row, space, type } from "../ui/tokens";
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
  /** A draft's machine and folder buttons, first in the row under the input. */
  lead?: () => JSX.Element | null;
  /** Why the draft could not be sent, over the card. */
  error?: () => string | null;
  /** Receives the input while it is mounted and `undefined` after, so the caller can put the caret in it. */
  inputRef?: (ref: InputRef | undefined) => void;
};

/** Space around the card, matching the conversation's. */
const PAD = platform.desktop ? space(4) : space(6);
/** Space inside the card around the input and its row. */
const INSET = platform.desktop ? space(3) : space(4);
/** The side of Send and Stop. */
const KEY = platform.desktop ? space(7) : space(9);
/** A control row's height; the kit draws the box 8 in from its edge, so it moves out like a menu button's text and keeps the same gaps. */
const CHECK = { minHeight: row.control, justifyContent: "center", marginLeft: -space(2), marginRight: space(2) } as const;

/** Send or Stop, also the follow-up panel's Ask: filled with the accent when `primary` can act, muted when it cannot, outlined when not `primary`. */
export const actionKey = (testID: string, glyph: "send" | "stop", label: string, enabled: boolean, primary: boolean, press: () => void) => (
  <View
    testID={testID}
    role="button"
    accessibilityLabel={label}
    accessibilityState={{ disabled: !enabled }}
    disabled={!enabled}
    focusable={enabled}
    onPress={press}
    class={primary && enabled ? "bg-primary text-primary-foreground" : primary ? "bg-muted text-muted-foreground" : "border border-border text-foreground"}
    hoverStyle={enabled ? { opacity: 0.85 } : undefined}
    activeStyle={enabled ? { opacity: 0.7 } : undefined}
    focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 2 }}
    style={{ width: KEY, height: KEY, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: token("radius") }}
  >
    <Icon glyph={glyph} size="small" label={null} />
  </View>
);

/** Puts the caret in a composer's input now, or as soon as the input mounts when it is not there yet. */
export function caret() {
  let input: InputRef | undefined;
  let pending = false;
  const focus = () => {
    pending = !input;
    if (!input) return;
    input.focus();
    setAccessibilityFocus(input);
  };
  const ref = (next: InputRef | undefined) => {
    input = next;
    if (next && pending) focus();
  };
  return { ref, focus };
}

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
  cleanup(() => props.inputRef?.(undefined));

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
  };

  const selectAgent = (encoded: string) => {
    const found = choices().find((c) => c.value === encoded);
    if (found) props.onAgent?.(found.agent, found.model);
  };

  const selectWorkflow = (name: string) => {
    props.onWorkflow?.(name);
  };

  return (
    <View testID="composer" style={{ paddingHorizontal: PAD, paddingBottom: PAD, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: content, gap: space(2) }}>
        {props.error?.() ? (
          <Text testID="composer-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
            {props.error!()!}
          </Text>
        ) : null}
        <View
          testID="composer-card"
          class="bg-card border border-border"
          focusWithinStyle={{ borderColor: token("ring") }}
          style={{ borderRadius: token("radius"), paddingTop: INSET, paddingHorizontal: INSET, paddingBottom: space(2), gap: space(2) }}
        >
          <Input
            ref={(r) => props.inputRef?.(r)}
            testID="composer-input"
            multiline
            accessibilityLabel={t("composer.input")}
            placeholder={t("composer.placeholder")}
            value={text()}
            disabled={!props.online() || draftSending()}
            onChange={onInput}
            class="text-card-foreground"
            style={{
              fontSize: type.body.size,
              lineHeight: type.body.line,
              minHeight: type.body.line * lines.min,
              maxHeight: type.body.line * lines.max,
              placeholderColor: token("muted-foreground"),
              caretColor: token("ring"),
            }}
          />
          <View testID="composer-controls" style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space(4), minHeight: row.control }}>
              {props.lead?.()}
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
                style={CHECK}
                disabled={!props.online() || goalPending() || draftSending()}
                onChange={(e) => void toggleGoal(e)}
              />
              <Checkbox
                testID="composer-swarm"
                label={t("composer.swarm")}
                checked={props.swarm()}
                size="small"
                style={CHECK}
                disabled={props.locked() || draftSending() || !props.online()}
                onChange={toggleSwarm}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: row.control }}>
              {props.status() === "running" ? actionKey("composer-stop", "stop", t("composer.stop"), props.online() && !isStopping(), false, () => void halt()) : null}
              {actionKey("composer-send", "send", t("composer.send"), sendable(), true, () => void submit())}
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
