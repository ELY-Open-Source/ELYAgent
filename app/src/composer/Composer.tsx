import { cleanup, computed, effect, platform, Scroll, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type InputRef, type JSX, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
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
import { chatColumn } from "../ui/chatWidth";
import { columnPadX, lines, radius, row, space, type } from "../ui/tokens";
import { canSend, pickWorkflow, workflowChoices } from "./model";
import { agentSetup } from "./agentSetup";
import { GoalControl } from "./GoalControl";
import { ComposerKey, KEY } from "./Keys";
import { Notes } from "./Notes";
import { Picker } from "./Picker";
import { addImages, attachSize, Chips, fileChip, skillChip, pastFrame, IMAGES, imageCount, LIMIT, localFiles, pickImages, type Chip } from "./Attachments";
import { ContextRing } from "./ContextRing";
import type { Writing } from "./gate";
import { recall, type Sent } from "./history";
import { StatusLine, type Place } from "./StatusLine";
import { Queue } from "./Queue";
import { mention, menuWord, slashOpen, Suggest, type Skills, type SkillsState } from "./Suggest";
import { createComposerState, type ComposerState } from "./state";
import { sendKeys, type SendKey } from "../commands/shortcuts";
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
  /** The open session's folder. */
  place?: () => Place | null;
  /** The git branch checked out there. */
  branch?: () => string | null;
  /** What the user sent in this session, oldest first. */
  sent?: () => readonly Sent[];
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
  onQueue?: (id: string, action: QueueAction) => Promise<{ queue?: readonly Queued[] } | void>;
  /** True while the agent waits on the user; `approval` then shows above the input card, or in its place where both do not fit. */
  asking?: () => boolean;
  /** Gets the height, in points, the request may take before it scrolls. */
  approval?: (room: () => number, compact: () => boolean, badges: () => JSX.Element | null, stop: { halt: () => Promise<void>; error: () => string | null }, beside: { alone: () => boolean; writing: Writing }) => JSX.Element;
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

export { caret, ComposerKey } from "./Keys";

/** Space inside the card around the input and its row, and inside the queue's card. */
const INSET = platform.desktop ? space(3) : space(4);
/** The narrowest desktop pickers row that stays one row. */
const ONE_ROW = 480;
/** Sentinel menu item for turning Swarm off inside an existing Swarm session's workflow menu. */
const SWARM_OFF = "\u001f:swarm-off";
/** Space under a card that has no line below it, matching the conversation's. */
const PAD = platform.desktop ? space(4) : space(6);
/** The least height that has room for the line under the card. */
const LINE_NEED = 520;
/** The least height a request takes above the input card; with less left, as on a small phone with its keyboard up, it takes the card's place. */
const ASK_NEED = 200;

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

  const workflows = () => workflowChoices(props.workflows());

  const resolvedWorkflow = () => {
    if (props.locked()) return props.workflow();
    return pickWorkflow(props.workflows(), props.workflow());
  };

  const isSwarm = computed(() => props.swarm());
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
  const existingWorkflowItems = () => [...workflows(), ...(props.locked() && props.onSessionSwarm && isSwarm() ? [{ value: SWARM_OFF, label: t("composer.swarm.off") }] : [])];
  /** Runs one change under the lock `tok` holds on `key`, logs its failure and hands `fail` why. */
  const during = async (key: string, tok: number, end: (key: string, tok: number) => void, what: string, run: () => Promise<unknown> | void, fail?: (message: string) => void) => {
    try {
      await run();
    } catch (e) {
      console.error(`composer: ${what} failed for ${key}: ${e}`);
      fail?.(failureText(e));
    } finally {
      end(key, tok);
    }
  };
  const setup = agentSetup(props, {
    draftSending,
    canEditExistingConfig,
    change: (what, run) => {
      const key = props.sessionKey();
      return during(key, state.beginPendingConfig(key), state.endPendingConfig, what, run);
    },
  });
  const { resolvedAgent, resolvedModel, mainCaps } = setup;

  const chips = () => state.chips(props.sessionKey());
  /** The chips shown over the input: a file or folder the "@" menu wrote (a folder's path ends in "/") stays a word in the text instead. */
  const shown = () => chips().filter((c) => c.attach.kind !== "file");
  const written = (list: readonly Chip[]) => list.flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : []));
  /** What goes with the draft: the shown chips and the files the menu wrote, which the draft still names (`state.setDraft`). */
  const outgoing = (list: readonly Chip[]) => list.filter((c) => c.attach.kind !== "file" || !c.attach.path.endsWith("/"));
  const noImage = () => chips().some((c) => c.attach.kind === "image") && mainCaps()?.image === false;
  const attached = computed(() => attachSize(outgoing(chips())));
  const overFrame = computed(() => pastFrame(text(), attached()));
  const attachErrors = () => [
    ...(noImage() ? [t("composer.attach.no_image")] : []),
    ...(overFrame() ? [t("composer.attach.frame")] : []),
    ...state.chipErrors(props.sessionKey()),
  ];
  /** Writes `paths` at the end of `key`'s draft as the "@" menu does. */
  const name = (key: string, paths: readonly string[]) => {
    for (const path of paths) {
      const was = state.draft(key);
      const lead = was === "" || /\s$/.test(was) ? was : `${was} `;
      const next = mention(lead, { kind: "file", start: lead.length, end: lead.length, query: "" }, path);
      if (!written(state.chips(key)).includes(path)) state.setChips(key, [...state.chips(key), fileChip(path)]);
      state.setDraft(key, path.endsWith("/") ? `${next.text} ` : next.text);
    }
  };
  /** Takes what the user pasted or dropped: images are attached, files in the session's folder named in the text. */
  const take = async (files: readonly File[], uris: readonly string[], large: readonly string[]) => {
    if (!(files.length || uris.length || large.length) || !props.online() || draftSending()) return;
    // Where it was dropped, and whose files its paths are: the user may be elsewhere once it is read.
    const place = props.files && props.locked() ? props.place?.() : null;
    const pick = state.beginPick(props.sessionKey());
    const key = pick.key;
    const fail = (message: string) => {
      if (pick.live()) state.setChipErrors(key(), [...state.chipErrors(key()), message]);
    };
    state.setChipErrors(key(), large.map((file) => t("composer.attach.too_large", { name: file })));
    try {
      await state.whenLoaded;
      if (!pick.live()) return void console.error(`composer: what was pasted or dropped for ${key()} is not added, its draft is gone`);
      state.restore(key());
      const local = await localFiles(uris, place?.local ? place.dir : null, platform.os === "windows", fail);
      if (!pick.live()) return void console.error(`composer: files read for ${key()} dropped, their draft is gone`);
      name(key(), local.paths);
      await addImages([...files, ...local.images], state.draft(key()), () => outgoing(state.chips(key())), pick.live, (chip) => state.setChips(key(), [...state.chips(key()), chip]), fail);
    } finally {
      pick.end();
    }
  };
  /** Files are dragged over the card. */
  const over = signal(false);
  const attach = async () => {
    const pick = state.beginPick(props.sessionKey());
    const key = pick.key;
    const fail = (message: string) => {
      if (pick.live()) state.setChipErrors(key(), [...state.chipErrors(key()), message]);
    };
    state.setChipErrors(key(), []);
    try {
      await pickImages(text(), () => outgoing(state.chips(key())), pick.live, (chip) => state.setChips(key(), [...state.chips(key()), chip]), fail);
    } catch (e) {
      console.error(`composer: image picker failed for ${key()}: ${e}`);
      fail(String(e));
    } finally {
      pick.end();
    }
  };
  const focused = signal(false);
  /** When the user last changed the text of the input, of a queued message or of an answer. */
  const editedAt = signal(-Infinity);
  const edited = () => editedAt.set(performance.now());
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
  const at = computed(() => {
    const d = dismissed();
    return menuWord(text(), cursor(), written(chips()), d && d.key === props.sessionKey() ? d : null);
  });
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

  const sendable = computed(() =>
    !noImage() &&
    !overFrame() &&
    !state.picking(props.sessionKey()) &&
    canSend({
      text: text(),
      online: props.online(),
      sending: isSending() || configPending() || goalPending() || swarmPending(),
      locked: props.locked(),
      swarm: props.swarm(),
      agent: resolvedAgent(),
      workflow: resolvedWorkflow(),
      ready: props.canSubmit ? props.canSubmit() : true,
    }));

  const onInput = (e: { value: string }) => {
    const c = cursor();
    if (c !== null) {
      const caret = Math.max(0, c.end + e.value.length - text().length);
      cursor.set({ start: caret, end: caret });
    }
    state.setDraft(props.sessionKey(), e.value);
    edited();
  };

  const submit = async () => {
    if (!sendable()) return;
    const key = props.sessionKey();
    const raw = text();
    const gen = state.draftGen(key);
    const sent = chips();
    await during(key, state.beginSending(key), state.endSending, "send", async () => {
      const kept = (await props.onSend(raw, outgoing(sent).map((c) => c.attach))) === false;
      state.dropSent(key);
      if (kept) return;
      state.clearDraftIf(key, gen);
      const ids = new Set(sent.map((c) => c.id));
      state.setChips(key, state.chips(key).filter((c) => !ids.has(c.id) || c.attach.kind === "file"));
      state.setChipErrors(key, []);
    });
  };

  recall({
    key: props.sessionKey,
    text,
    caret: cursor,
    ready: () => focused() && state.loaded() && asked() === null && !draftSending() && Boolean(props.sent),
    sent: () => props.sent!(),
    put: (next) => {
      state.setDraft(props.sessionKey(), next);
      cursor.set(null);
      input?.setSelection(next.length);
    },
  });

  /** Sends the agent's own command that compacts its context; null where it has none or cannot take a message now. */
  const compaction = () => {
    const command = props.locked() ? props.commands?.().find((c) => c.name === "compact" || c.name === "compress") : undefined;
    if (!command || !props.online() || isSending() || configPending() || goalPending() || swarmPending()) return null;
    return () => {
      const key = props.sessionKey();
      void during(key, state.beginSending(key), state.endSending, command.name, () => props.onSend(`/${command.name}`, []));
    };
  };

  const returns = sendKeys(() => props.sendKey?.() ?? null, focused, () => void submit());

  const halt = async () => {
    if (!props.onStop || !props.online() || isStopping()) return;
    const key = props.sessionKey();
    const at = props.turnAt?.() ?? null;
    state.setStopError(key, null);
    await during(key, state.beginStopping(key), state.endStopping, "stop", props.onStop, (message) => state.setStopError(key, { message, at }));
  };

  const toggleGoal = async (next: boolean, replace = false, limit?: GoalLimit) => {
    if (!props.online() || goalPending() || configPending() || swarmPending() || draftSending()) return;
    const key = props.sessionKey();
    await during(key, state.beginPendingGoal(key, next), state.endPendingGoal, "goal update", () => props.onGoal(next, replace || undefined, limit));
  };

  const updateSwarm = async (workflow: string | null) => {
    if (!canEditExistingSwarm()) return;
    const key = props.sessionKey();
    await during(key, state.beginPendingSwarm(key, workflow !== null), state.endPendingSwarm, "swarm update", () => props.onSessionSwarm!(workflow));
  };

  const toggleDraftSwarm = (next: boolean) => {
    if (draftSending() || !props.online()) return;
    props.onSwarm?.(next);
  };

  const selectWorkflow = (name: string) => {
    if (props.locked()) {
      void updateSwarm(name === SWARM_OFF ? null : name);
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
  /** A message being edited that leaves the queue (the turn sent it) hands a changed text to the draft, unless the save on its way lands. */
  effect(() => {
    const key = props.sessionKey();
    const list = props.queue?.();
    const e = state.queueEditing(key);
    if (!e || !list || !state.loaded() || state.pendingQueue().has(key) || list.some((q) => q.id === e.id)) return;
    untracked(() => {
      state.setQueueEditing(key, null);
      if (!e.text.trim() || e.text === e.was) return;
      state.restore(key);
      const draft = state.draft(key);
      state.setDraft(key, draft.trim() ? `${draft}\n\n${e.text}` : e.text);
    });
  });
  const queueEditing = () => {
    const e = state.queueEditing(props.sessionKey());
    return e && (props.queue?.() ?? []).some((q) => q.id === e.id) ? e : null;
  };
  const visible = () => props.height?.() ?? windowSize().height;
  /** The message last offered to the running turn: that it was not taken is told only while it is queued. */
  const steered = signal<{ key: string; id: string } | null>(null);
  effect(() => {
    const at = steered();
    if (!at || at.key !== props.sessionKey() || state.pendingQueue().has(at.key) || (props.queue?.() ?? []).some((q) => q.id === at.id)) return;
    untracked(() => {
      steered.set(null);
      state.setQueueError(at.key, null);
    });
  });
  const queueAction = async (id: string, action: QueueAction) => {
    const key = props.sessionKey();
    if (!props.onQueue || state.pendingQueue().has(key)) return;
    state.setQueueError(key, null);
    const change = async () => {
      const after = await props.onQueue!(id, action);
      if (action.kind === "edit") state.setQueueEditing(key, null);
      // Core answers a message the agent did not take with the queue still holding it.
      if (action.kind === "steer" && after?.queue?.some((q) => q.id === id)) throw new Error("the agent did not take it");
    };
    if (action.kind === "steer") steered.set({ key, id });
    await during(key, state.beginPendingQueue(key), state.endPendingQueue, `queue ${action.kind} of ${id}`, change, (message) => state.setQueueError(key, action.kind === "steer" ? t("composer.queue.steer_failed") : message));
  };
  const compact = () => Boolean(props.compact?.());
  const narrowPhone = () => !platform.desktop && windowSize().width > 0 && windowSize().width < 360;
  const padX = () => columnPadX(windowSize().width);
  /** With less height the line under the card goes, and the setting and the context ring stand in the card. */
  const inline = computed(() => compact() || visible() < LINE_NEED);
  const padBottom = () => (compact() ? space(1) : !inline() ? space(2) : narrowPhone() ? space(3) : PAD);
  /** The gap between the composer's parts and inside its card: halved on a compact height. */
  const gapY = () => (compact() ? space(1) : space(2));
  const inset = () => (narrowPhone() ? space(3) : INSET);
  const inputH = signal<number>(type.body.line * lines.min);
  const controlsH = signal<number>(row.control);
  const notesH = signal(0);
  const errorH = signal(0);
  const statusH = signal<number>(row.control);
  /** The height of a request above the input card. */
  const askH = signal(0);
  const showChips = () => shown().length > 0;
  const hasNotes = () => Boolean(props.error?.()) || attachErrors().length > 0 || queueError() !== null || noteStop() !== null;
  /** The approval card shows the stop error itself while it stands in for the input card. */
  const noteStop = () => (alone() ? null : stopError());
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
  const freeBeside = (controls: number) => {
    const card = compact()
      ? padBottom() + 2 * space(1) + 2 + (slot() === "pickers" ? space(1) + controls : 0)
      : padBottom() + inset() + space(2) + 2 + space(2) + controls + (inline() ? 0 : statusH() + gapY());
    return visible() - card - (compact() ? Math.max(type.body.line, KEY) : type.body.line);
  };
  /** The request leaves the input card no room, or the height is compact: it takes the card's place. */
  function alone(): boolean {
    return asking() !== null && (compact() || besideAsk() < ASK_NEED);
  }
  /** What a request may take beside the input card and a line of whatever failed. */
  function besideAsk(): number {
    return freeBeside(controlsH()) - gapY() - (notesH() || errorH() ? type.small.line + gapY() : 0);
  }
  /** Told once per change, so the input card is not made anew, which would take the caret from the user. */
  const replaced = computed(alone);
  /** The user is writing here, to a request that comes: the input holds text, or a queued message is open for editing; `at` is when that last changed. */
  const editedId = computed(() => queueEditing()?.id ?? null);
  const begun = computed(() => text() !== "" || editedId() !== null);
  const stirred = signal(-Infinity);
  effect(() => {
    text();
    editedId();
    stirred.set(performance.now());
  });
  const writing = { on: begun, at: stirred, editedAt, edited };
  const free = computed(() => freeBeside(controlsH()) - (asking() !== null && !alone() ? askH() + gapY() : 0));
  /** Each part's frame plus one row: the menu (without its heading when the rest would not fit) and a queued message being edited always take it, then the errors scroll in at least a line, then the queue and the attachments take it or fold to a count. */
  const MENU_NEED = () => (compact() ? 0 : row.text - space(2)) + space(1) + 1 + gapY() + row.text;
  const QUEUE_NEED = () => (compact() ? 2 * space(2) + 2 : 2 * INSET + 2 + type.smallStrong.line + space(2)) + gapY() + row.text;
  const CHIPS_NEED = () => gapY() + row.control;
  /** Wrapped onto two lines the pickers would push the parts that must show into the conversation's room: they stay on one. */
  const squeezed = computed(() => {
    const menu = asked() !== null ? MENU_NEED() - (row.text - space(2)) : 0;
    const queue = editing() && queued() !== null ? QUEUE_NEED() : 0;
    return !compact() && freeBeside(2 * row.control) < menu + queue + (notesH() || errorH() ? type.small.line + gapY() : 0);
  });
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
  /** The most height a request takes: with the input card, what that card leaves and at most half the screen. */
  const askRoom = () => {
    const share = visible() * (queued() !== null ? 0.35 : 0.5);
    return compact() ? visible() - padBottom() : alone() ? share : Math.min(share, besideAsk());
  };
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
      {showChips() && (compact() || alone() || !chipsShown()) ? badge("composer-attachments-count", "attach", shown().length, t("queue.files", { n: shown().length })) : null}
    </>
  );
  const pickers = () => (
    <>
      {props.lead?.()}
      {inline() ? setup.button(pickersW) : null}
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
          items={workflows}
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
      {inline() && props.context?.() ? <ContextRing window={() => props.context!()!} /> : null}
      {mainCaps()?.image ? (
        <IconKey testID="composer-attach" glyph="attach" label={t("composer.attach")} disabled={!props.online() || draftSending() || imageCount(chips()) >= IMAGES} onPress={() => void attach()} />
      ) : null}
      {props.status() === "running" ? (
        <ComposerKey testID="composer-stop" glyph="stop" label={() => t("composer.stop")} enabled={() => props.online() && !isStopping()} primary={false} onPress={() => void halt()} />
      ) : null}
      <ComposerKey testID="composer-send" glyph="send" label={() => t("composer.send")} enabled={sendable} primary={true} onPress={() => void submit()} />
    </View>
  );

  return (
    <View testID="composer" style={{ paddingHorizontal: padX(), paddingBottom: padBottom(), alignItems: "center" }}>
      <View style={{ ...chatColumn(), gap: gapY() }}>
        {hasNotes() && (!compact() || slot() === "notes") ? (
          <Notes error={props.error} busy={props.busy} stop={noteStop} attach={attachErrors} queue={queueError} room={() => fit().notes} gap={gapY} onError={(h) => errorH.set(h)} onNotes={(h) => notesH.set(h)} />
        ) : null}
        {queueCard() ? (
          <Queue
            items={() => props.queue?.() ?? []}
            running={() => props.status() === "running"}
            steers={() => mainCaps()?.steer === true}
            online={props.online}
            onAction={(id, action) => void queueAction(id, action)}
            busy={() => state.pendingQueue().has(props.sessionKey())}
            editing={queueEditing}
            onEditing={(next) => {
              if (queueEditing() && next) edited();
              state.setQueueEditing(props.sessionKey(), next);
            }}
            room={() => (alone() ? visible() * 0.15 : rooms().queue)}
            compact={compact}
            sendKey={() => props.sendKey?.() ?? null}
          />
        ) : null}
        {asking() !== null ? (
          <View onLayout={(e) => askH.set(e.bounds.size.height)} style={{ width: "100%" }}>
            {props.approval?.(askRoom, compact, badges, { halt, error: stopError }, { alone, writing })}
          </View>
        ) : null}
        {replaced() ? null : <View
          testID="composer-card"
          onFileDragEnter={platform.desktop ? () => over.set(true) : undefined}
          onFileDragLeave={platform.desktop ? () => over.set(false) : undefined}
          onFileDrop={
            platform.desktop
              ? (e) => {
                  over.set(false);
                  void take([], e.uris, []);
                }
              : undefined
          }
          class="bg-card"
          focusWithinStyle={{ borderColor: token("ring") }}
          style={{
            borderWidth: 1,
            borderColor: over() ? token("ring") : hairline(),
            borderRadius: radius.panel,
            paddingTop: compact() ? space(1) : inset(),
            paddingHorizontal: inset(),
            paddingBottom: compact() ? space(1) : space(2),
            gap: gapY(),
            ...tactile("border-color"),
          }}
        >
          {over() ? (
            <View testID="composer-drop" class="bg-card" style={{ pointerEvents: "none", position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 1, alignItems: "center", justifyContent: "center", borderRadius: radius.panel }}>
              <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
                {t("composer.drop")}
              </Text>
            </View>
          ) : null}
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
              pasteMaxSize={LIMIT}
              onPaste={(e) => void take(e.files, e.files.length ? [] : e.uris, e.tooLarge.map((f) => f.name))}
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
              <View onLayout={(e) => pickersW.set(e.bounds.size.width)} style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: pickersW() < ONE_ROW && !squeezed() ? "wrap" : "nowrap", alignItems: "center", columnGap: space(3), minHeight: row.control }}>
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
        {inline() || replaced() ? null : (
          <StatusLine setup={setup.button} place={() => props.place?.() ?? null} branch={() => props.branch?.() ?? null} context={() => props.context?.() ?? null} compact={compaction()} onHeight={(h) => statusH.set(h)} />
        )}
      </View>
    </View>
  );
}
