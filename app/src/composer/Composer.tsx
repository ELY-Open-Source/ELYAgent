import { cleanup, computed, effect, platform, Scroll, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type InputRef, type JSX, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Failed } from "../net/core";
import type { Attach } from "../protocol/Attach";
import type { Command } from "../protocol/Command";
import type { FileMatches } from "../protocol/FileMatches";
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
import { agentChoices, agentKey, canSend, DEFAULT_LEVEL, draftPermission, formatAgentChoice, modelChoicesForAgent, offersPlan, pickAgent, pickLevel, pickWorkflow, spokenAgentChoice, workflowChoices } from "./model";
import { GoalControl } from "./GoalControl";
import { Picker } from "./Picker";
import { Chips, fileChip, skillChip, FRAME, frameSize, IMAGES, imageCount, pickImages, type Chip } from "./Attachments";
import { ContextRing } from "./ContextRing";
import { Queue } from "./Queue";
import { mention, menuWord, slashOpen, Suggest, type Skills, type SkillsState } from "./Suggest";
import { createComposerState, type ComposerState } from "./state";
import { sendKeys, type SendKey } from "../commands/shortcuts";
import { Setup, SetupRow } from "./Setup";
import { SwarmControl } from "./SwarmControl";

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
  /** The session's `active` time, which Core sets as each turn starts and ends: a failed stop shows while it stays the same. */
  turnAt?: () => number | null;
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
  /** Resolving false keeps the input: the text went to a draft the user has since moved away from. */
  onSend: (text: string, attach: Attach[]) => Promise<unknown>;
  /** The agent's slash commands, offered when the text starts with "/". */
  commands?: () => readonly Command[];
  /** The enabled skills the "/" menu lists after the commands, for the machine and folder `source` names. */
  skills?: Skills;
  /** Lists the session folder for "@"; not offered on a draft, which has no session yet. */
  files?: (query: string) => Promise<FileMatches>;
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
  approval?: (room: () => number, compact: () => boolean, badges: () => JSX.Element | null, stop: { halt: () => Promise<void>; error: () => string | null }) => JSX.Element;
  /** The height the composer's screen leaves above the keyboard; the window's when absent. */
  height?: () => number;
  /** Mid-session Swarm enable/switch/disable (`session.swarm`); undefined keeps existing Swarm controls read-only. */
  onSessionSwarm?: (workflow: string | null) => Promise<unknown> | void;
  onWorkflow?: (workflow: string) => void;
  /** Reads the agent and workflow catalogs again when a selector menu opens (A68). */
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
  /** The folder is held by an automation's run (A84): its name and how to open the run, shown in place of the error. */
  busy?: () => { name: string; open: () => void } | null;
  /** Receives the input while it is mounted and `undefined` after, so the caller can put the caret in it. */
  inputRef?: (ref: InputRef | undefined) => void;
  /** The desktop's send key (null or absent: return types a line break). */
  sendKey?: () => SendKey | null;
};

/** Space around the card, matching the conversation's. */
const PAD = platform.desktop ? space(4) : space(6);
/** Space inside the card around the input and its row. */
const INSET = platform.desktop ? space(3) : space(4);
/** The queue card's padding (Queue's INSET). */
const QUEUE_INSET = platform.desktop ? space(3) : space(4);
/** The side of Send and Stop. */
const KEY = platform.desktop ? space(7) : space(9);
/** The narrowest desktop pickers row that stays one row. */
const ONE_ROW = 480;
/** Sentinel menu item for turning Swarm off inside an existing Swarm session's workflow menu. */
const SWARM_OFF = "\u001f:swarm-off";

/** Send or Stop, also the follow-up panel's Ask: vermilion accent key with hover ink-inversion when `primary` can act, muted when disabled, unframed when secondary. */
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
    return on() ? "text-foreground" : "text-muted-foreground";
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
        ...tactile("background-color, opacity, transform"),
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
  let input: InputRef | undefined;

  let activeKey = untracked(props.sessionKey);
  effect(() => {
    const next = props.sessionKey();
    if (next === activeKey) return;
    if (activeKey.startsWith("new:") && next.startsWith("new:")) state.forget(activeKey);
    activeKey = next;
  });
  effect(() => state.restore(props.sessionKey()));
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
  const agentSpoken = () => {
    const a = resolvedAgent();
    return a ? spokenAgentChoice(a, resolvedModel(), props.agents()) : null;
  };
  const agentValue = () => {
    const a = resolvedAgent();
    return a ? agentKey(a, resolvedModel()) : null;
  };

  const isSwarm = computed(() => props.swarm());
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
  /** The chips shown over the input: a file or folder the "@" menu wrote (a folder's path ends in "/") stays a word in the text instead. */
  const shown = () => chips().filter((c) => c.attach.kind !== "file");
  const written = (list: readonly Chip[]) => list.flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : []));
  /** What goes with the draft: the shown chips and the files the menu wrote, which the draft still names (`state.setDraft`). */
  const outgoing = (list: readonly Chip[]) => list.filter((c) => c.attach.kind !== "file" || !c.attach.path.endsWith("/"));
  const noImage = () => chips().some((c) => c.attach.kind === "image") && mainCaps()?.image === false;
  const overFrame = computed(() => frameSize(text(), outgoing(chips())) > FRAME);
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
      await pickImages(text(), outgoing(state.chips(key)), pick.live, (chip) => state.setChips(key, [...state.chips(key), chip]), fail);
    } catch (e) {
      console.error(`composer: image picker failed for ${key}: ${e}`);
      if (pick.live()) fail(String(e));
    } finally {
      pick.end();
    }
  };
  const focused = signal(false);
  /** The selection, moved with each edit until the input reports it; null puts the caret at the end. */
  const cursor = signal<{ start: number; end: number } | null>(null);
  effect(() => {
    props.sessionKey();
    cursor.set(null);
  });
  /** The word whose menu Escape closed: it stays closed until the text, the session or the caret's word changes. */
  const dismissed = signal<{ key: string; text: string; start: number } | null>(null);
  effect(() => {
    const d = dismissed();
    if (d && (d.key !== props.sessionKey() || d.text !== text() || menuWord(text(), cursor(), written(chips()), null)?.start !== d.start)) dismissed.set(null);
  });
  const at = () => {
    const d = dismissed();
    return menuWord(text(), cursor(), written(chips()), d && d.key === props.sessionKey() ? d : null);
  };
  /** The skills of the machine and folder `props.skills` names, asked when the text starts with "/" and again when that source changes; none while the source is null. */
  const skillState = signal<SkillsState>("loading");
  const skillSource = computed(() => (props.skills && text().startsWith("/") ? props.skills.source() : null));
  let skillAsk = 0;
  effect(() => {
    const at = skillSource();
    const from = untracked(() => props.skills);
    const ask = ++skillAsk;
    skillState.set("loading");
    if (at === null || !from) return;
    untracked(from.list).then(
      (list) => {
        if (ask === skillAsk) skillState.set(list);
      },
      (e) => {
        console.error(`composer: listing skills for ${JSON.stringify(at)} failed: ${e}`);
        if (ask === skillAsk) skillState.set("failed");
      },
    );
  });
  const skills = () => (props.skills ? skillState() : null);
  /** The open menu's session and kind: a menu shows only for the session and kind it opened for. */
  const asked = computed(() => {
    const word = at();
    if (!word || draftSending()) return null;
    if (word.kind === "command" && !slashOpen(word.query, props.commands?.() ?? [], skills())) return null;
    if (word.kind === "file" && (!props.files || !props.locked())) return null;
    return `${props.sessionKey()}:${word.kind}`;
  });
  const choose = (kind: "command" | "file" | "skill", value: string) => {
    const key = props.sessionKey();
    const word = at();
    if (!word) return;
    if (kind === "command") return state.setDraft(key, `/${value} `);
    if (kind === "skill") {
      state.setChips(key, [...state.chips(key).filter((c) => !(c.attach.kind === "skill" && c.attach.name === value)), skillChip(value)]);
      return state.setDraft(key, "");
    }
    const next = mention(text(), word, value);
    if (!written(state.chips(key)).includes(value)) state.setChips(key, [...state.chips(key), fileChip(value)]);
    state.setDraft(key, next.text);
    cursor.set({ start: next.caret, end: next.caret });
    input?.setSelection(next.caret);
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
    const c = cursor();
    if (c !== null) {
      const caret = Math.max(0, c.end + e.value.length - text().length);
      cursor.set({ start: caret, end: caret });
    }
    state.setDraft(props.sessionKey(), e.value);
  };

  const submit = async () => {
    if (!sendable()) return;
    const key = props.sessionKey();
    const raw = text();
    const gen = state.draftGen(key);
    const sent = chips();
    const tok = state.beginSending(key);
    try {
      const kept = (await props.onSend(raw, outgoing(sent).map((c) => c.attach))) === false;
      state.dropSent(key);
      if (kept) return;
      state.clearDraftIf(key, gen);
      const ids = new Set(sent.map((c) => c.id));
      state.setChips(key, state.chips(key).filter((c) => !ids.has(c.id) || c.attach.kind === "file"));
      state.setChipErrors(key, []);
    } catch (e) {
      console.error(`composer: send failed for ${key}: ${e}`);
    } finally {
      state.endSending(key, tok);
    }
  };

  const returns = sendKeys(() => props.sendKey?.() ?? null, focused, () => void submit());

  const halt = async () => {
    if (!props.onStop || !props.online() || isStopping()) return;
    const key = props.sessionKey();
    const tok = state.beginStopping(key);
    const at = props.turnAt?.() ?? null;
    state.setStopError(key, null);
    try {
      await props.onStop();
    } catch (e) {
      console.error(`composer: stop failed for ${key}: ${e}`);
      state.setStopError(key, { message: e instanceof Failed ? e.failure.message : String(e), at });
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
  /** A failed stop's reason while its turn still runs. */
  const stopError = () => {
    const e = state.stopError(props.sessionKey());
    return e !== null && props.status() === "running" && e.at === (props.turnAt?.() ?? null) ? e.message : null;
  };
  /** A message being edited that leaves the queue (the turn sent it) hands a changed text to the draft. */
  effect(() => {
    const key = props.sessionKey();
    const list = props.queue?.();
    const e = state.queueEditing(key);
    if (!e || !list || list.some((q) => q.id === e.id)) return;
    untracked(() => {
      state.setQueueEditing(key, null);
      if (!e.text.trim() || e.text === e.was) return;
      const draft = state.draft(key);
      state.setDraft(key, draft.trim() ? `${draft}\n\n${e.text}` : e.text);
    });
  });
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
  const padBottom = () => (compact() ? space(1) : narrowPhone() ? space(3) : PAD);
  /** The gap between the composer's parts and inside its card: halved on a compact height. */
  const gapY = () => (compact() ? space(1) : space(2));
  const inset = () => (narrowPhone() ? space(3) : INSET);
  const inputH = signal<number>(type.body.line * lines.min);
  const controlsH = signal<number>(row.control);
  const notesH = signal(0);
  const errorH = signal(0);
  const showChips = () => shown().length > 0;
  const hasNotes = () => Boolean(props.error?.()) || attachErrors().length > 0 || queueError() !== null || noteStop() !== null;
  /** The approval card shows the stop error itself while it stands in for the input card. */
  const noteStop = () => (asking() === null ? stopError() : null);
  /** On a compact height the input row (with Send and the counts) always shows, and one more slot goes to the first of: the menu, the queued message being edited, the errors, the pickers. */
  const editing = computed(() => queueEditing() !== null);
  const slot = computed((): "approval" | "menu" | "queue" | "notes" | "pickers" | null =>
    !compact() ? null : asking() !== null ? "approval" : noteStop() !== null ? "notes" : asked() !== null ? "menu" : editing() ? "queue" : hasNotes() ? "notes" : "pickers",
  );
  /** The pickers' row width: a desktop row of at least ONE_ROW shortens their names instead of wrapping; on a phone they wrap within it, or scroll sideways in one row on a compact height. */
  const pickersW = signal(0);
  effect(() => {
    if (!attachErrors().length && queueError() === null && noteStop() === null) notesH.set(0);
  });
  effect(() => {
    if (!props.error?.()) errorH.set(0);
  });
  /** What the composer's height leaves once the card's frame, its pickers row and the input's first line are set aside. */
  const free = computed(() => {
    const card = compact()
      ? padBottom() + 2 * space(1) + 2 + (slot() === "pickers" ? space(1) + controlsH() : 0)
      : padBottom() + inset() + space(2) + 2 + space(2) + controlsH();
    return visible() - card - (compact() ? Math.max(type.body.line, KEY) : type.body.line);
  });
  /** Each part's frame plus one row: the menu (without its heading when the rest would not fit) and a queued message being edited always take it, then the errors scroll in at least a line, then the queue and the attachments take it or fold to a count. */
  const MENU_NEED = () => (compact() ? 0 : row.text - space(2)) + space(1) + 1 + gapY() + row.text;
  const QUEUE_NEED = () => (compact() ? 2 * space(2) + 2 : 2 * QUEUE_INSET + 2 + type.smallStrong.line + space(2)) + gapY() + row.text;
  const CHIPS_NEED = () => gapY() + row.control;
  const fit = computed(() => {
    let left = free();
    const take = (want: boolean, need: number, must: boolean) => {
      if (!want || (left < need && !must)) return false;
      left -= need;
      return true;
    };
    const wantMenu = asked() !== null && (!compact() || slot() === "menu");
    const wantQueue = queued() !== null && (compact() ? slot() === "queue" : true);
    const all = !compact() || slot() === "notes" ? (notesH() ? notesH() + gapY() : 0) + (errorH() ? errorH() + gapY() : 0) : 0;
    const musts = (editing() && wantQueue ? QUEUE_NEED() : 0) + (all ? type.small.line + gapY() : 0);
    const bare = !compact() && wantMenu && left - MENU_NEED() - musts < 0;
    const menu = take(wantMenu, MENU_NEED() - (bare ? row.text - space(2) : 0), true);
    const edited = editing() && take(wantQueue, QUEUE_NEED(), true);
    const notes = all ? Math.min(all, Math.max(type.small.line + gapY(), left)) : 0;
    left -= notes;
    const queue = edited || (!editing() && take(wantQueue, QUEUE_NEED(), false));
    const chips = take(showChips() && !compact(), CHIPS_NEED(), false);
    return { menu, bare, queue, chips, notes: Math.max(type.small.line, notes - gapY()), left: Math.max(0, left) };
  });
  /** The input grows to its line cap with what the parts leave, never below one line. */
  const inputMax = () => Math.min(type.body.line * (compact() ? 2 : lines.max), type.body.line + fit().left);
  /** The heights the queue, the menu and the chips may scroll in: a row each, plus what the input leaves, shared 2 : 2 : 1. */
  const rooms = computed(() => {
    const f = fit();
    const weight = (f.menu ? 2 : 0) + (f.queue ? 2 : 0) + (f.chips ? 1 : 0);
    const left = Math.max(0, f.left - Math.max(0, inputH() - type.body.line));
    const share = (w: number) => (weight ? (left * w) / weight : 0);
    return { menu: row.text + share(2), queue: row.text + share(2), chips: row.control + share(1) };
  });
  const queueCard = computed(() => fit().queue);
  const menuShown = computed(() => fit().menu);
  const chipsShown = computed(() => fit().chips);
  /** A count with its glyph: the badge a folded part leaves in the input row (compact) or the pickers row. */
  const badge = (testID: string, glyph: "chat" | "attach", n: number, label: string) => (
    <View testID={testID} accessible accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space(1), height: row.control }}>
      <Icon glyph={glyph} size="small" variant="muted" label={null} />
      <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"] }}>
        {String(n)}
      </Text>
    </View>
  );
  const queueCount = () => {
    const n = (props.queue?.() ?? []).length;
    return badge("composer-queue-count", "chat", n, t("queue.title", { n }));
  };
  const badges = () => (
    <>
      {queued() !== null && !queueCard() ? queueCount() : null}
      {showChips() && (compact() || asking() !== null || !chipsShown()) ? badge("composer-attachments-count", "attach", shown().length, t("queue.files", { n: shown().length })) : null}
    </>
  );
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
  const pickers = () => (
    <>
      {props.lead?.()}
      <Setup
        testID="composer-setup"
        label={agentLabel}
        shown={() => setupParts(agentDisplay()).join(" · ")}
        spoken={() => setupParts(agentSpoken()).join(", ")}
        muted={() => resolvedAgent() === null}
        disabled={setupOff}
        onOpen={props.onRefresh}
        width={pickersW}
        resetKey={props.sessionKey}
        online={props.online}
      >
        {setupRows}
      </Setup>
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
      <View testID="composer-switches" style={{ flexDirection: "row", flexShrink: 0 }}>
        <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "none", borderWidth: 1, borderColor: hairline(), borderRadius: radius.control }} />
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
        />
      </View>
      {compact() ? null : badges()}
    </>
  );
  const keys = () => (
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
  );

  const errorLine = () =>
    props.error?.() ? (
      props.busy?.() ? (
        <View testID="composer-busy" role="alert" onLayout={(e) => errorH.set(e.bounds.size.height)} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space(2) }}>
          <Text class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
            {t("busy.automation", { name: props.busy()!.name })}
          </Text>
          <View testID="composer-busy-open" role="link" accessibilityLabel={t("busy.open")} onPress={() => props.busy?.()?.open()} hoverStyle={{ opacity: 0.78 }} style={tactile("opacity")}>
            <Text class="text-accent" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
              {t("busy.open")}
            </Text>
          </View>
        </View>
      ) : (
        <Text testID="composer-error" role="alert" onLayout={(e) => errorH.set(e.bounds.size.height)} class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
          {props.error!()!}
        </Text>
      )
    ) : null;
  const notesBlock = () =>
    attachErrors().length || queueError() !== null || noteStop() !== null ? (
      <View onLayout={(e) => notesH.set(e.bounds.size.height)} style={{ gap: space(2) }}>
        {noteStop() !== null ? (
          <Text testID="stop-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
            {t("composer.error.stop_failed", { reason: noteStop()! })}
          </Text>
        ) : null}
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
    ) : null;
  return (
    <View testID="composer" style={{ paddingHorizontal: padX(), paddingBottom: padBottom(), alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: content, gap: gapY() }}>
        {hasNotes() && (!compact() || slot() === "notes") ? (
          <Scroll testID="composer-notes" style={{ flexShrink: 1, maxHeight: fit().notes }} contentStyle={{ gap: gapY() }}>
            {errorLine()}
            {notesBlock()}
          </Scroll>
        ) : null}
        {queueCard() ? (
          <Queue
            items={() => props.queue?.() ?? []}
            running={() => props.status() === "running"}
            online={props.online}
            onAction={(id, action) => void queueAction(id, action)}
            busy={() => state.pendingQueue().has(props.sessionKey())}
            editing={queueEditing}
            onEditing={(next) => state.setQueueEditing(props.sessionKey(), next)}
            room={() => (asking() !== null ? visible() * 0.15 : rooms().queue)}
            compact={compact}
            sendKey={() => props.sendKey?.() ?? null}
          />
        ) : null}
        {asking() !== null ? props.approval?.(
          () => (compact() ? visible() - padBottom() : visible() * (queued() !== null ? 0.25 : 0.45)),
          compact,
          badges,
          { halt, error: stopError },
        ) : <View
          testID="composer-card"
          class="bg-card"
          focusWithinStyle={{ borderColor: token("ring") }}
          style={{
            borderWidth: 1,
            borderColor: hairline(),
            borderRadius: radius.panel,
            paddingTop: compact() ? space(1) : inset(),
            paddingHorizontal: inset(),
            paddingBottom: compact() ? space(1) : space(2),
            gap: gapY(),
            ...tactile("border-color"),
          }}
        >
          {asked() !== null && menuShown() ? (
            <Suggest
              trigger={() => at()!}
              commands={() => props.commands?.() ?? []}
              skills={skills}
              files={props.files!}
              onPick={choose}
              onClose={() => dismissed.set({ key: props.sessionKey(), text: text(), start: at()?.start ?? -1 })}
              keys={focused}
              room={() => rooms().menu}
              compact={() => compact() || fit().bare}
            />
          ) : null}
          {chipsShown() ? (
            <Chips items={shown} disabled={draftSending} room={() => rooms().chips} onRemove={(id) => state.setChips(props.sessionKey(), chips().filter((c) => c.id !== id))} />
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2) }}>
            <Input
              ref={(r) => {
                input = r;
                props.inputRef?.(r);
              }}
              testID="composer-input"
              multiline
              accessibilityLabel={t("composer.input")}
              placeholder={t("composer.placeholder")}
              value={text()}
              disabled={!props.online() || draftSending()}
              submitBehavior={returns()}
              onSubmit={() => void submit()}
              onChange={onInput}
              onSelectionChange={(e) => cursor.set({ start: e.start, end: e.end })}
              onLayout={(e) => inputH.set(e.bounds.size.height)}
              onFocus={() => focused.set(true)}
              onBlur={() => focused.set(false)}
              class="text-card-foreground"
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: type.body.size,
                lineHeight: type.body.line,
                minHeight: Math.min(type.body.line * (compact() ? 1 : lines.min), inputMax()),
                maxHeight: inputMax(),
                placeholderColor: token("muted-foreground"),
                caretColor: token("ring"),
              }}
            />
            {compact() ? badges() : null}
            {compact() ? keys() : null}
          </View>
          <View testID="composer-controls" onLayout={(e) => controlsH.set(e.bounds.size.height)} style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2), display: compact() && slot() !== "pickers" ? "none" : "flex" }}>
            {platform.desktop ? (
              <View onLayout={(e) => pickersW.set(e.bounds.size.width)} style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: pickersW() < ONE_ROW ? "wrap" : "nowrap", alignItems: "center", columnGap: space(3), minHeight: row.control }}>
                {pickers()}
              </View>
            ) : (
              <Scroll
                testID="composer-pickers"
                horizontal
                scrollbar={false}
                keyboardShouldPersistTaps="handled"
                onLayout={(e) => pickersW.set(e.bounds.size.width)}
                style={{ flex: 1, minWidth: 0, minHeight: row.control, marginLeft: -space(2) }}
                contentStyle={{
                  flexDirection: "row",
                  flexWrap: compact() ? "nowrap" : "wrap",
                  width: compact() ? undefined : pickersW(),
                  alignItems: "center",
                  columnGap: space(2),
                  minHeight: row.control,
                  paddingLeft: space(2),
                }}
              >
                {pickers()}
              </Scroll>
            )}
            {compact() ? null : keys()}
          </View>
        </View>}
      </View>
    </View>
  );
}
