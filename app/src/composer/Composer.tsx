import { cleanup, computed, effect, platform, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type InputRef, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Choice } from "../protocol/Choice";
import type { Status } from "../protocol/Status";
import type { Workflow } from "../protocol/Workflow";
import { hairline, TogglePill } from "../settings/controls";
import { Icon, Input } from "../ui/kit";
import { columnPadX, content, lines, row, space, type } from "../ui/tokens";
import { agentChoices, agentKey, canSend, DEFAULT_LEVEL, formatAgentChoice, modelChoicesForAgent, pickAgent, pickLevel, pickWorkflow, workflowChoices } from "./model";
import { GoalControl } from "./GoalControl";
import { Picker } from "./Picker";

export type ComposerState = {
  draft: (key: string) => string;
  setDraft: (key: string, value: string) => void;
  clearDraftIf: (key: string, expected: string) => void;
  prunePrefix: (prefix: string, keep?: ReadonlySet<string>) => void;
  sending: () => ReadonlyMap<string, number>;
  beginSending: (key: string) => number;
  endSending: (key: string, tok: number) => void;
  stopping: () => ReadonlyMap<string, number>;
  beginStopping: (key: string) => number;
  endStopping: (key: string, tok: number) => void;
  pendingGoal: () => ReadonlyMap<string, { value: boolean; token: number }>;
  beginPendingGoal: (key: string, value: boolean) => number;
  endPendingGoal: (key: string, tok: number) => void;
  pendingConfig: () => ReadonlyMap<string, number>;
  beginPendingConfig: (key: string) => number;
  endPendingConfig: (key: string, tok: number) => void;
};

/** Per-session reactive state shared across Composer mounts; per-key monotonic tokens isolate machines and stop stale `finally` clears. */
export function createComposerState(): ComposerState {
  let seq = 0;
  const drafts = signal<ReadonlyMap<string, string>>(new Map());
  const sending = signal<ReadonlyMap<string, number>>(new Map());
  const stopping = signal<ReadonlyMap<string, number>>(new Map());
  const pendingGoal = signal<ReadonlyMap<string, { value: boolean; token: number }>>(new Map());
  const pendingConfig = signal<ReadonlyMap<string, number>>(new Map());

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

  const beginFlag = (sig: typeof sending, key: string): number => {
    const tok = ++seq;
    untracked(() => {
      const next = new Map(sig());
      next.set(key, tok);
      sig.set(next);
    });
    return tok;
  };

  const endFlag = (sig: typeof sending, key: string, tok: number) => {
    untracked(() => {
      if (sig().get(key) !== tok) return;
      const next = new Map(sig());
      next.delete(key);
      sig.set(next);
    });
  };

  const beginPendingGoal = (key: string, value: boolean): number => {
    const tok = ++seq;
    untracked(() => {
      const next = new Map(pendingGoal());
      next.set(key, { value, token: tok });
      pendingGoal.set(next);
    });
    return tok;
  };

  const endPendingGoal = (key: string, tok: number) => {
    untracked(() => {
      if (pendingGoal().get(key)?.token !== tok) return;
      const next = new Map(pendingGoal());
      next.delete(key);
      pendingGoal.set(next);
    });
  };

  return {
    draft: (key) => drafts().get(key) ?? "",
    setDraft,
    clearDraftIf,
    prunePrefix,
    sending,
    beginSending: (key) => beginFlag(sending, key),
    endSending: (key, tok) => endFlag(sending, key, tok),
    stopping,
    beginStopping: (key) => beginFlag(stopping, key),
    endStopping: (key, tok) => endFlag(stopping, key, tok),
    pendingGoal,
    beginPendingGoal,
    endPendingGoal,
    pendingConfig,
    beginPendingConfig: (key) => beginFlag(pendingConfig, key),
    endPendingConfig: (key, tok) => endFlag(pendingConfig, key, tok),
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
  /** True while `status()` is `"running"` only because Goal is waiting out a retry delay. */
  retrying?: () => boolean;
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
  /** Called when Goal is toggled or replaced (`replace = true`). */
  onGoal: (on: boolean, replace?: boolean) => Promise<unknown> | void;
  onSwarm?: (on: boolean) => void;
  onAgent?: (agent: string, model: string | null) => void;
  onLevel?: (level: string | null, agent: string | null, model: string | null) => void;
  /** Mid-session same-agent model / thinking-level update (`session.config`); undefined keeps existing pickers read-only. */
  onConfig?: (model: string | null, level: string | null) => Promise<unknown> | void;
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
  cleanup(() => props.inputRef?.(undefined));

  const choices = () => agentChoices(props.agents());
  const sameAgentChoices = () => modelChoicesForAgent(props.agents(), resolvedAgent());
  const activeAgentChoices = () => (props.locked() ? sameAgentChoices() : choices());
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
  const isSending = () => state.sending().has(props.sessionKey());
  const draftSending = () => !props.locked() && isSending();
  const isStopping = () => state.stopping().has(props.sessionKey());
  const goalPending = () => state.pendingGoal().has(props.sessionKey());
  const goalChecked = () => state.pendingGoal().get(props.sessionKey())?.value ?? props.goal();
  const configPending = () => state.pendingConfig().has(props.sessionKey());
  const canEditExistingConfig = () => props.locked() && Boolean(props.onConfig) && props.online() && !configPending() && !goalPending();

  const sendable = () =>
    canSend({
      text: text(),
      online: props.online(),
      sending: isSending() || configPending() || goalPending(),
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
    const tok = state.beginSending(key);
    try {
      await props.onSend(raw);
      state.clearDraftIf(key, raw);
    } catch (e) {
      console.error(`composer: send failed for ${key}: ${e}`);
    } finally {
      state.endSending(key, tok);
    }
  };

  const halt = async () => {
    if (!props.onStop || !props.online() || isStopping()) return;
    const key = props.sessionKey();
    const tok = state.beginStopping(key);
    try {
      await props.onStop();
    } catch (e) {
      console.error(`composer: stop failed for ${key}: ${e}`);
    } finally {
      state.endStopping(key, tok);
    }
  };

  const toggleGoal = async (next: boolean, replace = false) => {
    if (!props.online() || goalPending() || configPending() || draftSending()) return;
    const key = props.sessionKey();
    const tok = state.beginPendingGoal(key, next);
    try {
      await props.onGoal(next, replace || undefined);
    } catch (err) {
      console.error(`composer: goal update failed for ${key}: ${err}`);
    } finally {
      state.endPendingGoal(key, tok);
    }
  };

  const toggleSwarm = (next: boolean) => {
    if (props.locked() || draftSending() || !props.online()) return;
    props.onSwarm?.(next);
  };

  const updateConfig = async (model: string | null, level: string | null) => {
    if (!props.onConfig || !props.online() || configPending()) return;
    const key = props.sessionKey();
    const tok = state.beginPendingConfig(key);
    try {
      await props.onConfig(model, level);
    } catch (err) {
      console.error(`composer: config update failed for ${key}: ${err}`);
    } finally {
      state.endPendingConfig(key, tok);
    }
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
                  label={() => (props.locked() ? t("composer.model") : t("composer.agent"))}
                  display={agentDisplay}
                  empty={() => t("composer.agent.none")}
                  items={() => activeAgentChoices().map((c) => ({ value: c.value, label: c.label, group: c.group }))}
                  value={agentValue}
                  disabled={() => (props.locked() ? !canEditExistingConfig() || sameAgentChoices().length === 0 : draftSending() || !props.online())}
                  onSelect={selectAgent}
                  onOpen={props.onRefresh}
                  onEmptyPress={props.onRefreshAgents ? () => { if (!props.locked()) props.onRefreshAgents?.(); } : undefined}
                  canRecover={props.canRecoverAgents ? () => !props.locked() && Boolean(props.canRecoverAgents?.()) : () => !props.locked()}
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
                  disabled={() => (props.locked() ? !canEditExistingConfig() || availableLevels().length === 0 : draftSending() || !props.online())}
                  onSelect={selectLevel}
                />
              ) : null}
              <GoalControl
                sessionKey={props.sessionKey}
                locked={props.locked}
                checked={goalChecked}
                running={() => props.status() === "running" && !props.retrying?.()}
                disabled={() => !props.online() || goalPending() || configPending() || draftSending()}
                onToggle={(next) => void toggleGoal(next)}
                onReplace={() => void toggleGoal(true, true)}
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
