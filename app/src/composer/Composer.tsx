import { cleanup, computed, effect, platform, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type InputRef, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Choice } from "../protocol/Choice";
import type { Status } from "../protocol/Status";
import type { Workflow } from "../protocol/Workflow";
import { hairline, TogglePill } from "../settings/controls";
import { Icon, Input } from "../ui/kit";
import { columnPadX, content, lines, row, space, type } from "../ui/tokens";
import { agentChoices, agentKey, canSend, DEFAULT_LEVEL, formatAgentChoice, pickAgent, pickLevel, pickWorkflow, workflowChoices } from "./model";
import { Picker } from "./Picker";

export type ComposerState = {
  draft: (key: string) => string;
  setDraft: (key: string, value: string) => void;
  clearDraftIf: (key: string, expected: string) => void;
  prunePrefix: (prefix: string, keep?: ReadonlySet<string>) => void;
  sending: () => ReadonlySet<string>;
  setSending: (key: string, on: boolean) => void;
  stopping: () => ReadonlySet<string>;
  setStopping: (key: string, on: boolean) => void;
  pendingGoal: () => ReadonlyMap<string, boolean>;
  setPendingGoal: (key: string, value: boolean | null) => void;
  clearPendingGoals: () => void;
};

/** Per-session reactive state shared across Composer mounts so drafts and in-flight sends survive phone navigation. */
export function createComposerState(): ComposerState {
  const drafts = signal<ReadonlyMap<string, string>>(new Map());
  const sending = signal<ReadonlySet<string>>(new Set());
  const stopping = signal<ReadonlySet<string>>(new Set());
  const pendingGoal = signal<ReadonlyMap<string, boolean>>(new Map());

  const setDraft = (key: string, value: string) => {
    const cur = drafts();
    if ((cur.get(key) ?? "") === value) return;
    const next = new Map(cur);
    if (value) next.set(key, value);
    else next.delete(key);
    drafts.set(next);
  };

  const clearDraftIf = (key: string, expected: string) => {
    const cur = drafts();
    if (cur.get(key) !== expected) return;
    const next = new Map(cur);
    next.delete(key);
    drafts.set(next);
  };

  const prunePrefix = (prefix: string, keep?: ReadonlySet<string>) => {
    const cur = drafts();
    let changed = false;
    const next = new Map(cur);
    for (const key of cur.keys()) {
      if (key.startsWith(prefix) && (!keep || !keep.has(key))) {
        next.delete(key);
        changed = true;
      }
    }
    if (changed) drafts.set(next);
  };

  const setFlag = (sig: typeof sending, key: string, on: boolean) => {
    const cur = sig();
    if (cur.has(key) === on) return;
    const next = new Set(cur);
    if (on) next.add(key);
    else next.delete(key);
    sig.set(next);
  };

  const setPendingGoal = (key: string, value: boolean | null) => {
    const next = new Map(pendingGoal());
    if (value === null) next.delete(key);
    else next.set(key, value);
    pendingGoal.set(next);
  };

  return {
    draft: (key) => drafts().get(key) ?? "",
    setDraft,
    clearDraftIf,
    prunePrefix,
    sending,
    setSending: (key, on) => setFlag(sending, key, on),
    stopping,
    setStopping: (key, on) => setFlag(stopping, key, on),
    pendingGoal,
    setPendingGoal,
    clearPendingGoals: () => {
      if (pendingGoal().size > 0) pendingGoal.set(new Map());
    },
  };
}

export type ComposerProps = {
  /** Identifies which session or draft owns the current text, so switching sessions keeps drafts separate. */
  sessionKey: () => string;
  /** Optional external reactive composer state kept across Composer unmounts (e.g. phone Level 2 <-> Level 1 navigation). */
  state?: ComposerState;
  /** Compact single-line inset layout on tight landscape viewports with a soft keyboard open. */
  compact?: () => boolean;
  /** True on an existing session: agent/model, workflow and Swarm are fixed; Goal remains live. */
  locked: () => boolean;
  /** Running shows the Stop button beside Send; null in draft mode. */
  status: () => Status | null;
  goal: () => boolean;
  swarm: () => boolean;
  agent: () => string | null;
  model: () => string | null;
  level?: (agent?: string | null, model?: string | null) => string | null;
  levels?: (agent: string, model: string | null) => readonly Choice[];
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
  onLevel?: (level: string | null, agent: string | null, model: string | null) => void;
  onWorkflow?: (workflow: string) => void;
  /** Refreshes agent/workflow catalogs when a selector menu opens (legacy/test hook). */
  onRefresh?: () => void;
  /** Recovers only the agent catalog when the agent picker is empty. */
  onRefreshAgents?: () => void;
  /** Reactive gate indicating the agent catalog failed and may be retried via the empty picker. */
  canRecoverAgents?: () => boolean;
  /** Recovers only the workflow catalog when the workflow picker is empty. */
  onRefreshWorkflows?: () => void;
  /** Reactive gate indicating the workflow catalog failed and may be retried via the empty picker. */
  canRecoverWorkflows?: () => boolean;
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
/** Optical alignment on desktop rows so TogglePill aligns flush with Picker edges when wrapping. */
const PILL_MARGIN = platform.desktop ? ({ marginLeft: -space(2), marginRight: space(2) } as const) : undefined;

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
  const state = props.state ?? createComposerState();
  const text = () => state.draft(props.sessionKey());

  let activeKey = untracked(props.sessionKey);
  effect(() => {
    const next = props.sessionKey();
    if (next === activeKey) return;
    if (activeKey.startsWith("new:") && next.startsWith("new:")) state.setDraft(activeKey, "");
    activeKey = next;
  });

  effect(() => {
    if (!props.online()) state.clearPendingGoals();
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
  const availableLevels = computed<readonly Choice[]>(() => {
    if (props.swarm()) return [];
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
    if (props.swarm()) return false;
    if (props.locked()) return Boolean(props.level?.(resolvedAgent(), resolvedModel()));
    return availableLevels().length > 0;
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
  const isSending = () => state.sending().has(props.sessionKey());
  const draftSending = () => !props.locked() && isSending();
  const isStopping = () => state.stopping().has(props.sessionKey());
  const goalPending = () => state.pendingGoal().has(props.sessionKey());
  const goalChecked = () => state.pendingGoal().get(props.sessionKey()) ?? props.goal();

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

  const onInput = (e: { value: string }) => {
    state.setDraft(props.sessionKey(), e.value);
  };

  const submit = async () => {
    if (!sendable()) return;
    const key = props.sessionKey();
    const raw = text();
    state.setSending(key, true);
    try {
      await props.onSend(raw);
      state.clearDraftIf(key, raw);
    } catch (e) {
      console.error(`composer: send failed for ${key}: ${e}`);
    } finally {
      state.setSending(key, false);
    }
  };

  const halt = async () => {
    if (!props.onStop || !props.online() || isStopping()) return;
    const key = props.sessionKey();
    state.setStopping(key, true);
    try {
      await props.onStop();
    } catch (e) {
      console.error(`composer: stop failed for ${key}: ${e}`);
    } finally {
      state.setStopping(key, false);
    }
  };

  const toggleGoal = async (next: boolean) => {
    if (!props.online() || goalPending() || draftSending()) return;
    const key = props.sessionKey();
    state.setPendingGoal(key, next);
    try {
      await props.onGoal(next);
    } catch (err) {
      console.error(`composer: goal toggle failed for ${key}: ${err}`);
    } finally {
      state.setPendingGoal(key, null);
    }
  };

  const toggleSwarm = (next: boolean) => {
    if (props.locked() || draftSending() || !props.online()) return;
    props.onSwarm?.(next);
  };

  const selectAgent = (encoded: string) => {
    const found = choices().find((c) => c.value === encoded);
    if (found) props.onAgent?.(found.agent, found.model);
  };

  const selectLevel = (val: string) => {
    props.onLevel?.(val === DEFAULT_LEVEL ? null : val, resolvedAgent(), resolvedModel());
  };

  const selectWorkflow = (name: string) => {
    props.onWorkflow?.(name);
  };

  const compact = () => Boolean(props.compact?.());
  const narrowPhone = () => !platform.desktop && windowSize().width > 0 && windowSize().width < 360;
  const padX = () => columnPadX(windowSize().width);
  const padBottom = () => (compact() ? space(2) : narrowPhone() ? space(3) : PAD);
  const inset = () => (narrowPhone() ? space(3) : INSET);

  return (
    <View testID="composer" style={{ paddingHorizontal: padX(), paddingBottom: padBottom(), alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: content, gap: space(2) }}>
        {props.error?.() ? (
          <Text testID="composer-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
            {props.error!()!}
          </Text>
        ) : null}
        <View
          testID="composer-card"
          class="bg-card"
          focusWithinStyle={{ borderColor: token("ring") }}
          style={{
            borderWidth: 1,
            borderColor: hairline(),
            borderRadius: token("radius"),
            paddingTop: compact() ? space(2) : inset(),
            paddingHorizontal: inset(),
            paddingBottom: space(2),
            gap: space(2),
          }}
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
              minHeight: type.body.line * (compact() ? 1 : lines.min),
              maxHeight: type.body.line * (compact() ? 2 : lines.max),
              placeholderColor: token("muted-foreground"),
              caretColor: token("ring"),
            }}
          />
          <View testID="composer-controls" style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                columnGap: platform.desktop ? space(4) : space(2),
                minHeight: row.control,
              }}
            >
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
                  onEmptyPress={props.onRefreshWorkflows}
                  canRecover={props.canRecoverWorkflows}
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
                  onEmptyPress={props.onRefreshAgents}
                  canRecover={props.canRecoverAgents}
                />
              )}
              {showLevel() ? (
                <Picker
                  testID="composer-level"
                  sharedId="composer-level"
                  label={() => t("composer.level")}
                  display={levelDisplay}
                  empty={() => t("composer.level")}
                  items={levelItems}
                  value={() => resolvedLevel() ?? DEFAULT_LEVEL}
                  disabled={() => props.locked() || draftSending() || !props.online()}
                  onSelect={selectLevel}
                />
              ) : null}
              <TogglePill
                testID="composer-goal"
                label={t("composer.goal")}
                checked={goalChecked}
                disabled={() => !props.online() || goalPending() || draftSending()}
                onChange={(next) => void toggleGoal(next)}
                style={PILL_MARGIN}
              />
              <TogglePill
                testID="composer-swarm"
                label={t("composer.swarm")}
                checked={props.swarm}
                disabled={() => props.locked() || draftSending() || !props.online()}
                onChange={toggleSwarm}
                style={PILL_MARGIN}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: Math.max(row.control, KEY) }}>
              {props.status() === "running" ? actionKey("composer-stop", "stop", t("composer.stop"), props.online() && !isStopping(), false, () => void halt()) : null}
              {actionKey("composer-send", "send", t("composer.send"), sendable(), true, () => void submit())}
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
