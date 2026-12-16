import { cleanup, computed, effect, platform, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type InputRef, type JSX, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Failed } from "../net/core";
import type { Attach } from "../protocol/Attach";
import type { Command } from "../protocol/Command";
import type { FileEntry } from "../protocol/FileEntry";
import type { Window } from "../protocol/Window";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Choice } from "../protocol/Choice";
import type { GoalLimit } from "../protocol/GoalLimit";
import type { Permission } from "../protocol/Permission";
import type { QueueAction } from "../protocol/QueueAction";
import type { Queued } from "../protocol/Queued";
import type { Status } from "../protocol/Status";
import type { Workflow } from "../protocol/Workflow";
import { hairline, IconKey, rowHover } from "../settings/controls";
import { Icon, Input } from "../ui/kit";
import { press, tactile } from "../ui/motion";
import { columnPadX, content, lines, radius, row, space, type } from "../ui/tokens";
import { agentChoices, agentKey, canSend, DEFAULT_LEVEL, draftPermission, formatAgentChoice, mainAgent, modelChoicesForAgent, offersPlan, pickAgent, pickLevel, pickWorkflow, workflowChoices } from "./model";
import { GoalControl } from "./GoalControl";
import { Picker } from "./Picker";
import { Chips, fileChip, FRAME, frameSize, IMAGES, imageCount, pickImages, type Chip } from "./Attachments";
import { ContextRing } from "./ContextRing";
import { Queue } from "./Queue";
import { Suggest, trigger } from "./Suggest";
import { SwarmControl } from "./SwarmControl";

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
  pendingSwarm: () => ReadonlyMap<string, { value: boolean; token: number }>;
  beginPendingSwarm: (key: string, value: boolean) => number;
  endPendingSwarm: (key: string, tok: number) => void;
  /** One queue change in flight per session, with its error and the message being edited. */
  pendingQueue: () => ReadonlyMap<string, number>;
  beginPendingQueue: (key: string) => number;
  endPendingQueue: (key: string, tok: number) => void;
  queueError: (key: string) => string | null;
  setQueueError: (key: string, message: string | null) => void;
  queueEditing: (key: string) => { id: string; text: string } | null;
  setQueueEditing: (key: string, next: { id: string; text: string } | null) => void;
  /** The attachments waiting with each session's draft. */
  chips: (key: string) => readonly Chip[];
  setChips: (key: string, next: readonly Chip[]) => void;
  /** Why images were not added, in order, until the next pick or send. */
  chipErrors: (key: string) => readonly string[];
  setChipErrors: (key: string, next: readonly string[]) => void;
  /** Starts a photo pick for `key`: `live` turns false once the key is pruned, and `end` forgets the pick. */
  beginPick: (key: string) => { live: () => boolean; end: () => void };
};

/** Per-session reactive state shared across Composer mounts; per-key monotonic tokens isolate machines and stop stale `finally` clears. */
export function createComposerState(): ComposerState {
  let seq = 0;
  const drafts = signal<ReadonlyMap<string, string>>(new Map());
  const sending = signal<ReadonlyMap<string, number>>(new Map());
  const stopping = signal<ReadonlyMap<string, number>>(new Map());
  const pendingGoal = signal<ReadonlyMap<string, { value: boolean; token: number }>>(new Map());
  const pendingConfig = signal<ReadonlyMap<string, number>>(new Map());
  const pendingSwarm = signal<ReadonlyMap<string, { value: boolean; token: number }>>(new Map());
  const pendingQueue = signal<ReadonlyMap<string, number>>(new Map());
  const queueErrors = signal<ReadonlyMap<string, string>>(new Map());
  const queueEdits = signal<ReadonlyMap<string, { id: string; text: string }>>(new Map());
  const chips = signal<ReadonlyMap<string, readonly Chip[]>>(new Map());
  const chipErrors = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const picks = new Map<string, Set<{ dead: boolean }>>();
  const put = <T,>(sig: { (): ReadonlyMap<string, T>; set: (v: ReadonlyMap<string, T>) => void }, key: string, value: T | null) =>
    untracked(() => {
      const next = new Map(sig());
      if (value === null) next.delete(key);
      else next.set(key, value);
      sig.set(next);
    });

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

  const setChips = (key: string, next: readonly Chip[]) =>
    untracked(() => {
      const kept = new Set(next.map((c) => c.id));
      for (const c of chips().get(key) ?? []) if (c.url && !kept.has(c.id)) URL.revokeObjectURL(c.url);
      put(chips, key, next.length ? next : null);
    });

  const prunePrefix = (prefix: string, keep?: ReadonlySet<string>) => {
    const drop = (key: string) => key.startsWith(prefix) && (!keep || !keep.has(key));
    for (const key of untracked(chips).keys()) if (drop(key)) setChips(key, []);
    for (const key of untracked(chipErrors).keys()) if (drop(key)) put(chipErrors, key, null);
    for (const [key, list] of picks) if (drop(key)) for (const p of list) p.dead = true;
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

  const beginPendingBool = (sig: typeof pendingGoal, key: string, value: boolean): number => {
    const tok = ++seq;
    untracked(() => {
      const next = new Map(sig());
      next.set(key, { value, token: tok });
      sig.set(next);
    });
    return tok;
  };

  const endPendingBool = (sig: typeof pendingGoal, key: string, tok: number) => {
    untracked(() => {
      if (sig().get(key)?.token !== tok) return;
      const next = new Map(sig());
      next.delete(key);
      sig.set(next);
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
    beginPendingGoal: (key, value) => beginPendingBool(pendingGoal, key, value),
    endPendingGoal: (key, tok) => endPendingBool(pendingGoal, key, tok),
    pendingConfig,
    beginPendingConfig: (key) => beginFlag(pendingConfig, key),
    endPendingConfig: (key, tok) => endFlag(pendingConfig, key, tok),
    pendingSwarm,
    beginPendingSwarm: (key, value) => beginPendingBool(pendingSwarm, key, value),
    endPendingSwarm: (key, tok) => endPendingBool(pendingSwarm, key, tok),
    pendingQueue,
    beginPendingQueue: (key) => beginFlag(pendingQueue, key),
    endPendingQueue: (key, tok) => endFlag(pendingQueue, key, tok),
    queueError: (key) => queueErrors().get(key) ?? null,
    setQueueError: (key, message) => put(queueErrors, key, message),
    queueEditing: (key) => queueEdits().get(key) ?? null,
    setQueueEditing: (key, next) => put(queueEdits, key, next),
    chips: (key) => chips().get(key) ?? [],
    setChips,
    chipErrors: (key) => chipErrors().get(key) ?? [],
    setChipErrors: (key, next) => put(chipErrors, key, next.length ? next : null),
    beginPick: (key) => {
      const p = { dead: false };
      const list = picks.get(key) ?? new Set();
      picks.set(key, list.add(p));
      return {
        live: () => !p.dead,
        end: () => {
          list.delete(p);
          if (!list.size) picks.delete(key);
        },
      };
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
  /** True while `status()` is `"running"` only because Goal is waiting out a retry delay. */
  retrying?: () => boolean;
  goal: () => boolean;
  /** The Goal's turn and token limits on an existing session. */
  goalLimit?: () => GoalLimit | null;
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
  onSend: (text: string, attach: Attach[]) => Promise<unknown>;
  /** The agent's slash commands, offered when the text starts with "/". */
  commands?: () => readonly Command[];
  /** Lists the session folder for "@"; not offered on a draft, which has no session yet. */
  files?: () => Promise<readonly FileEntry[]>;
  /** The context window the agent last reported. */
  context?: () => Window | null;
  onStop?: () => Promise<unknown>;
  /** Called when Goal is toggled or replaced (`replace = true`). */
  onGoal: (on: boolean, replace?: boolean, limit?: GoalLimit) => Promise<unknown> | void;
  onSwarm?: (on: boolean) => void;
  onAgent?: (agent: string, model: string | null) => void;
  onLevel?: (level: string | null, agent: string | null, model: string | null) => void;
  /** Mid-session same-agent model / thinking-level update (`session.config`); undefined keeps existing pickers read-only. */
  onConfig?: (model: string | null, level: string | null) => Promise<unknown> | void;
  /** The main agent's permission mode: the draft's, or the session's. */
  permission?: () => Permission;
  /** Sets the draft's mode, or the session's through `session.config`. */
  onPermission?: (permission: Permission) => Promise<unknown> | void;
  /** The session's queued messages, shown as cards over the input card. */
  queue?: () => readonly Queued[];
  onQueue?: (id: string, action: QueueAction) => Promise<unknown>;
  /** True while the agent waits on the user; `approval` then takes the input card's place. */
  asking?: () => boolean;
  /** Gets the height, in points, the request may take before it scrolls. */
  approval?: (room: () => number) => JSX.Element;
  /** The height the composer's screen leaves above the keyboard; the window's when absent. */
  height?: () => number;
  /** Mid-session Swarm enable/switch/disable (`session.swarm`); undefined keeps existing Swarm controls read-only. */
  onSessionSwarm?: (workflow: string | null) => Promise<unknown> | void;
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
/** The queue card's padding (Queue's INSET). */
const QUEUE_INSET = platform.desktop ? space(3) : space(4);
/** The side of Send and Stop. */
const KEY = platform.desktop ? space(7) : space(9);
/** Optical alignment on desktop rows so TogglePill aligns flush with Picker edges when wrapping. */
const PILL_MARGIN = platform.desktop ? ({ marginLeft: -space(2), marginRight: space(2) } as const) : undefined;
/** Sentinel menu item for turning Swarm off inside an existing Swarm session's workflow menu. */
const SWARM_OFF = "\u001f:swarm-off";

/** Send or Stop, also the follow-up panel's Ask: vermilion accent key with hover ink-inversion when `primary` can act, muted when disabled, hairline-framed when secondary. */
export function ComposerKey(props: {
  testID: string;
  glyph: "send" | "stop";
  label: () => string;
  enabled: () => boolean;
  primary: boolean;
  onPress: () => void;
}) {
  const pointerOver = signal(false);
  const on = () => props.enabled();
  const lit = () => pointerOver() && on();
  const bg = () => {
    if (props.primary) return on() ? (lit() ? token("foreground") : token("accent")) : token("muted");
    return lit() ? rowHover() : "transparent";
  };
  const cls = () => {
    if (props.primary) return on() ? (lit() ? "text-background" : "text-accent-foreground") : "text-muted-foreground";
    return "text-foreground";
  };
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label()}
      accessibilityState={{ disabled: !on() }}
      disabled={!on()}
      focusable={on()}
      onMouseEnter={() => pointerOver.set(true)}
      onMouseLeave={() => pointerOver.set(false)}
      onPress={() => {
        if (on()) props.onPress();
      }}
      class={cls()}
      activeStyle={on() ? press() : undefined}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 2 }}
      style={{
        width: KEY,
        height: KEY,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.key,
        backgroundColor: bg(),
        borderWidth: props.primary ? 0 : 1,
        borderColor: props.primary ? "transparent" : hairline(),
        ...tactile("background-color, border-color, opacity, transform"),
      }}
    >
      <Icon glyph={props.glyph} size="small" variant="current" label={null} />
    </View>
  );
}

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
  let swarmTrigger: ViewRef | undefined;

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
    if (!props.locked() && props.swarm()) return [];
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
    if (!props.locked() && props.swarm()) return false;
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
  const swarmPending = () => state.pendingSwarm().has(props.sessionKey());
  const swarmChecked = () => state.pendingSwarm().get(props.sessionKey())?.value ?? props.swarm();
  const canEditExistingConfig = () => props.locked() && Boolean(props.onConfig) && props.online() && !isSending() && !configPending() && !goalPending() && !swarmPending();
  const canEditExistingSwarm = () =>
    props.locked() && Boolean(props.onSessionSwarm) && props.online() && props.status() !== "running" && !isSending() && !swarmPending() && !configPending() && !goalPending();
  const existingWorkflowItems = () => {
    const list = workflows().map((w) => ({ value: w.value, label: w.label }));
    if (props.locked() && props.onSessionSwarm && isSwarm()) list.push({ value: SWARM_OFF, label: t("composer.swarm.off") });
    return list;
  };

  const chips = () => state.chips(props.sessionKey());
  const noImage = () => chips().some((c) => c.attach.kind === "image") && mainCaps()?.image === false;
  const overFrame = computed(() => frameSize(text(), chips()) > FRAME);
  const attachErrors = () => [
    ...(noImage() ? [t("composer.attach.no_image")] : []),
    ...(overFrame() ? [t("composer.attach.frame")] : []),
    ...state.chipErrors(props.sessionKey()),
  ];
  const attach = async () => {
    const key = props.sessionKey();
    const pick = state.beginPick(key);
    const fail = (message: string) => state.setChipErrors(key, [...state.chipErrors(key), message]);
    state.setChipErrors(key, []);
    try {
      await pickImages(text(), state.chips(key), pick.live, (chip) => state.setChips(key, [...state.chips(key), chip]), fail);
    } catch (e) {
      console.error(`composer: image picker failed for ${key}: ${e}`);
      if (pick.live()) fail(String(e));
    } finally {
      pick.end();
    }
  };
  const focused = signal(false);
  const dismissed = signal<{ key: string; text: string } | null>(null);
  effect(() => {
    const d = dismissed();
    if (d && (d.key !== props.sessionKey() || d.text !== text())) dismissed.set(null);
  });
  const asked = computed(() => {
    const at = trigger(text());
    const d = dismissed();
    if (!at || (d && d.key === props.sessionKey() && d.text === text()) || draftSending()) return null;
    if (at.kind === "command" && !(props.commands?.() ?? []).length) return null;
    if (at.kind === "file" && (!props.files || !props.locked())) return null;
    return `${props.sessionKey()}:${at.kind}`;
  });
  const choose = (kind: "command" | "file", value: string) => {
    const key = props.sessionKey();
    const at = trigger(text());
    if (!at) return;
    if (kind === "command") state.setDraft(key, `/${value} `);
    else {
      state.setDraft(key, text().slice(0, at.start));
      state.setChips(key, [...state.chips(key), fileChip(value)]);
    }
  };

  const sendable = () =>
    !noImage() &&
    !overFrame() &&
    canSend({
      text: text(),
      online: props.online(),
      sending: isSending() || configPending() || goalPending() || swarmPending(),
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
    const sent = chips();
    const tok = state.beginSending(key);
    try {
      await props.onSend(raw, sent.map((c) => c.attach));
      state.clearDraftIf(key, raw);
      if (state.chips(key) === sent) state.setChips(key, []);
      state.setChipErrors(key, []);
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

  const toggleGoal = async (next: boolean, replace = false, limit?: GoalLimit) => {
    if (!props.online() || goalPending() || configPending() || swarmPending() || draftSending()) return;
    const key = props.sessionKey();
    const tok = state.beginPendingGoal(key, next);
    try {
      await props.onGoal(next, replace || undefined, limit);
    } catch (err) {
      console.error(`composer: goal update failed for ${key}: ${err}`);
    } finally {
      state.endPendingGoal(key, tok);
    }
  };

  const updateSwarm = async (workflow: string | null) => {
    if (!canEditExistingSwarm()) return;
    const key = props.sessionKey();
    const tok = state.beginPendingSwarm(key, workflow !== null);
    try {
      await props.onSessionSwarm!(workflow);
    } catch (err) {
      console.error(`composer: swarm update failed for ${key}: ${err}`);
    } finally {
      state.endPendingSwarm(key, tok);
    }
  };

  const toggleDraftSwarm = (next: boolean) => {
    if (draftSending() || !props.online()) return;
    props.onSwarm?.(next);
  };

  const PERMISSIONS: readonly Permission[] = ["auto", "ask", "plan"];
  const mainCaps = () => {
    const id = props.locked() ? props.agent() : mainAgent(props.swarm(), resolvedAgent(), props.workflows().find((w) => w.name === resolvedWorkflow()) ?? null);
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
    const key = props.sessionKey();
    const tok = state.beginPendingConfig(key);
    try {
      await props.onPermission(next);
    } catch (err) {
      console.error(`composer: permission update failed for ${key}: ${err}`);
    } finally {
      state.endPendingConfig(key, tok);
    }
  };

  const updateConfig = async (model: string | null, level: string | null) => {
    if (!props.onConfig || !props.online() || isSending() || configPending() || goalPending() || swarmPending()) return;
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
    if (props.locked()) {
      if (name === SWARM_OFF) {
        void updateSwarm(null);
        return;
      }
      void updateSwarm(name);
      return;
    }
    props.onWorkflow?.(name);
  };

  const asking = computed(() => (props.asking?.() ? props.sessionKey() : null));
  const queued = computed(() => (props.onQueue && props.queue?.().length ? props.sessionKey() : null));
  const queueError = () => state.queueError(props.sessionKey());
  const queueEditing = () => {
    const e = state.queueEditing(props.sessionKey());
    return e && (props.queue?.() ?? []).some((q) => q.id === e.id) ? e : null;
  };
  const visible = () => props.height?.() ?? windowSize().height;
  const queueAction = async (id: string, action: QueueAction) => {
    const key = props.sessionKey();
    if (!props.onQueue || state.pendingQueue().has(key)) return;
    const tok = state.beginPendingQueue(key);
    state.setQueueError(key, null);
    try {
      await props.onQueue(id, action);
      if (action.kind === "edit") state.setQueueEditing(key, null);
    } catch (e) {
      console.error(`composer: queue ${action.kind} of ${id} failed for ${key}: ${e}`);
      state.setQueueError(key, e instanceof Failed ? e.failure.message : String(e));
    } finally {
      state.endPendingQueue(key, tok);
    }
  };
  const compact = () => Boolean(props.compact?.());
  const narrowPhone = () => !platform.desktop && windowSize().width > 0 && windowSize().width < 360;
  const padX = () => columnPadX(windowSize().width);
  const padBottom = () => (compact() ? space(2) : narrowPhone() ? space(3) : PAD);
  const inset = () => (narrowPhone() ? space(3) : INSET);
  const inputH = signal<number>(type.body.line * lines.min);
  const controlsH = signal<number>(row.control);
  const notesH = signal(0);
  const showChips = () => chips().length > 0;
  effect(() => {
    if (!attachErrors().length && queueError() === null) notesH.set(0);
  });
  /** The heights the queue, the menu and the chips may scroll in: what the composer's height leaves after the input, its controls, the notes and each part's own frame, shared 2 : 2 : 1. */
  const rooms = computed(() => {
    const card = padBottom() + (compact() ? space(2) : inset()) + space(2) + 2 + inputH() + space(2) + controlsH();
    const queue = queued() !== null && !(compact() && queueEditing() === null);
    const menu = asked() !== null;
    const listed = showChips() && !compact();
    const frames =
      (queue ? 2 * QUEUE_INSET + 2 + type.smallStrong.line + space(4) : queued() !== null ? 2 * QUEUE_INSET + 2 + type.smallStrong.line + space(2) : 0) +
      (menu ? row.text - space(1) + 1 + space(2) : 0) +
      (showChips() ? space(2) + (listed ? 0 : type.small.line) : 0) +
      (notesH() ? notesH() + space(2) : 0);
    const left = Math.max(0, visible() - card - frames);
    const parts = (queue ? 2 : 0) + (menu ? 2 : 0) + (listed ? 1 : 0);
    const share = (w: number) => (parts ? (left * w) / parts : 0);
    return { queue: share(2), menu: share(2), chips: share(1) };
  });

  return (
    <View testID="composer" style={{ paddingHorizontal: padX(), paddingBottom: padBottom(), alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: content, gap: space(2) }}>
        {props.error?.() ? (
          <Text testID="composer-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
            {props.error!()!}
          </Text>
        ) : null}
        {queued() !== null ? (
          <Queue
            items={() => props.queue?.() ?? []}
            running={() => props.status() === "running"}
            online={props.online}
            onAction={(id, action) => void queueAction(id, action)}
            busy={() => state.pendingQueue().has(props.sessionKey())}
            editing={queueEditing}
            onEditing={(next) => state.setQueueEditing(props.sessionKey(), next)}
            room={() => (asking() !== null ? visible() * 0.15 : rooms().queue)}
            compact={() => compact() && queueEditing() === null}
          />
        ) : null}
        {attachErrors().length || queueError() !== null ? (
          <View onLayout={(e) => notesH.set(e.bounds.size.height)} style={{ gap: space(2) }}>
            {attachErrors().length ? (
              <Text testID="attach-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                {attachErrors().join("\n")}
              </Text>
            ) : null}
            {queueError() !== null ? (
              <Text testID="queue-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                {`${t("queue.failed")}\n${queueError()}`}
              </Text>
            ) : null}
          </View>
        ) : null}
        {asking() !== null ? props.approval?.(() => visible() * (queued() !== null ? 0.25 : 0.45)) : <View
          testID="composer-card"
          class="bg-card"
          focusWithinStyle={{ borderColor: token("ring") }}
          style={{
            borderWidth: 1,
            borderColor: hairline(),
            borderRadius: radius.panel,
            paddingTop: compact() ? space(2) : inset(),
            paddingHorizontal: inset(),
            paddingBottom: space(2),
            gap: space(2),
            ...tactile("border-color"),
          }}
        >
          {asked() !== null ? (
            <Suggest
              trigger={() => trigger(text())!}
              commands={() => props.commands?.() ?? []}
              files={props.files!}
              taken={() => new Set(chips().flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : [])))}
              onPick={choose}
              onClose={() => dismissed.set({ key: props.sessionKey(), text: text() })}
              keys={focused}
              room={() => rooms().menu}
            />
          ) : null}
          {showChips() ? (
            compact() ? (
              <Text testID="composer-attachments-count" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                {t("queue.files", { n: chips().length })}
              </Text>
            ) : (
              <Chips items={chips} disabled={draftSending} room={() => rooms().chips} onRemove={(id) => state.setChips(props.sessionKey(), chips().filter((c) => c.id !== id))} />
            )
          ) : null}
          <Input
            ref={(r) => props.inputRef?.(r)}
            testID="composer-input"
            multiline
            accessibilityLabel={t("composer.input")}
            placeholder={t("composer.placeholder")}
            value={text()}
            disabled={!props.online() || draftSending()}
            onChange={onInput}
            onLayout={(e) => inputH.set(e.bounds.size.height)}
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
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
          <View testID="composer-controls" onLayout={(e) => controlsH.set(e.bounds.size.height)} style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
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
              {!isSwarm() || props.locked() ? (
                <Picker
                  testID="composer-agent"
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
                  resetKey={props.sessionKey}
                  online={props.online}
                />
              ) : null}
              {showLevel() ? (
                <Picker
                  testID="composer-level"
                  label={() => t("composer.level")}
                  display={levelDisplay}
                  empty={() => t("composer.level")}
                  items={levelItems}
                  value={() => resolvedLevel() ?? DEFAULT_LEVEL}
                  disabled={() => (props.locked() ? !canEditExistingConfig() || availableLevels().length === 0 : draftSending() || !props.online())}
                  onSelect={selectLevel}
                  resetKey={props.sessionKey}
                  online={props.online}
                />
              ) : null}
              <Picker
                testID="composer-workflow"
                label={() => t("composer.workflow")}
                display={() => resolvedWorkflow() ?? ""}
                empty={() => t("composer.workflow.none")}
                items={existingWorkflowItems}
                value={resolvedWorkflow}
                disabled={() => (props.locked() ? !canEditExistingSwarm() : draftSending() || !props.online())}
                onSelect={selectWorkflow}
                onOpen={() => {
                  props.onRefresh?.();
                  if (props.canRecoverWorkflows?.()) props.onRefreshWorkflows?.();
                }}
                onEmptyPress={props.onRefreshWorkflows}
                canRecover={props.canRecoverWorkflows}
                resetKey={props.sessionKey}
                online={props.online}
                present={isSwarm}
                onVanish={() => {
                  const ok = props.locked() ? canEditExistingSwarm() : !draftSending() && props.online();
                  if (!swarmTrigger || !ok) return;
                  swarmTrigger.focus();
                  setAccessibilityFocus(swarmTrigger);
                }}
              />
              {props.onPermission ? (
                <Picker
                  testID="composer-permission"
                  label={() => t("composer.permission")}
                  display={() => t(`composer.permission.${permission()}`)}
                  empty={() => t("composer.permission")}
                  items={permissionItems}
                  value={permission}
                  disabled={() => (props.locked() ? !canEditExistingConfig() : draftSending() || !props.online())}
                  onSelect={(v) => void selectPermission(v)}
                  resetKey={props.sessionKey}
                  online={props.online}
                />
              ) : null}
              <GoalControl
                sessionKey={props.sessionKey}
                locked={props.locked}
                checked={goalChecked}
                running={() => props.status() === "running" && !props.retrying?.()}
                disabled={() => !props.online() || goalPending() || configPending() || swarmPending() || draftSending()}
                online={props.online}
                onToggle={(next) => void toggleGoal(next)}
                onReplace={() => void toggleGoal(true, true)}
                limit={() => props.goalLimit?.() ?? null}
                onLimit={(limit) => void toggleGoal(true, false, limit)}
                style={PILL_MARGIN}
              />
              <SwarmControl
                sessionKey={props.sessionKey}
                locked={props.locked}
                checked={swarmChecked}
                disabled={() => draftSending() || !props.online()}
                online={props.online}
                canEditExisting={canEditExistingSwarm}
                items={() => workflows().map((w) => ({ value: w.value, label: w.label }))}
                canRecover={props.canRecoverWorkflows}
                onRefresh={props.onRefresh}
                onRefreshWorkflows={props.onRefreshWorkflows}
                onDraftToggle={toggleDraftSwarm}
                onSessionSwarm={(wf) => void updateSwarm(wf)}
                triggerRef={(el) => (swarmTrigger = el)}
                style={PILL_MARGIN}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: Math.max(row.control, KEY) }}>
              {props.context?.() ? <ContextRing window={() => props.context!()!} /> : null}
              {mainCaps()?.image ? (
                <IconKey testID="composer-attach" glyph="attach" label={t("composer.attach")} disabled={!props.online() || draftSending() || imageCount(chips()) >= IMAGES} onPress={() => void attach()} />
              ) : null}
              {props.status() === "running" ? (
                <ComposerKey testID="composer-stop" glyph="stop" label={() => t("composer.stop")} enabled={() => props.online() && !isStopping()} primary={false} onPress={() => void halt()} />
              ) : null}
              <ComposerKey testID="composer-send" glyph="send" label={() => t("composer.send")} enabled={sendable} primary={true} onPress={() => void submit()} />
            </View>
          </View>
        </View>}
      </View>
    </View>
  );
}
