import { cleanup, computed, createAnimatedValue, effect, platform, reduceMotion, signal, Text, token, untracked, View, windowSize, type ListRef, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Failed, type Head } from "../net/core";
import { parseUnifiedDiff, toFilesError, type DiffFile, type FilesError } from "../panel/files";
import type { Status } from "../protocol/Status";
import type { Tool } from "../protocol/Tool";
import { ActionKey, rowFocus, rowHover } from "../settings/controls";
import { DiffViewer, Icon, List, TextView } from "../ui/kit";
import { Breath, Shimmer } from "../ui/running";
import { MessageActions, type MessageActionsProps } from "./MessageActions";
import { duration, NUDGE, nudge, slide, tactile } from "../ui/motion";
import { columnPadX, content, dim, icon, markdown, radius, row as rows, space, type } from "../ui/tokens";
import { BlockCache, clip, duration as took, rows as turnRows, stuckReason, titleIsCommand, toolFacts, toolGlyph, toolTitle, toolView, trimAt, type Block, type Changes, type Clip, type Row, type ToolFacts, type Took } from "./model";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";

export type FlowProps = {
  events: () => readonly ThreadEvent[];
  /** The session's status on its main thread; null on a Worker thread, which never shows Continue. */
  status: () => Status | null;
  onOpen: (role: string) => void;
  /** Core is connected; actions that ask Core (Continue, consult rows, older pages) wait for it, and nothing shows as running. */
  online: () => boolean;
  /** Optional stricter gate for the stuck Continue button (e.g. disabled while `session.config` is in flight); defaults to `online`. */
  canContinue?: () => boolean;
  onContinue: () => void;
  /** Reads the page before the first event, resolving when the read ends whatever its result; `ready` runs once it arrives, before it lands. */
  onOlder: (ready: () => Promise<void>) => Promise<void>;
  /** The thread has events before the first one held. */
  more: () => boolean;
  /** What is known of the events before the first one held; read when `events` changes. */
  head?: () => Head;
  /** Drops the events before this seq, which `onOlder` reads back; absent where every event stays. */
  onTrim?: (seq: number) => void;
  /** Where the flow tells whether it stands at the thread's end, while it shows. */
  readers?: Set<() => boolean>;
  /** Reads a numbered turn's file changes as a unified diff; absent where turns have no changes card. */
  turnDiff?: (turn: number) => Promise<string>;
  /** Puts a user message's text in the composer; absent on Worker threads. */
  onEdit?: (text: string) => void;
  /** Restores the session's files to before a turn; shown while `checkpoints` holds. */
  onRewind?: (turn: number) => Promise<void>;
  /** The session's folder is a git work tree, so its turns have checkpoints. */
  checkpoints?: () => boolean;
  /** The turn Core says the files are rewound to before, undoable. */
  rewound?: () => number | null;
  /** The rewind to `rewound` failed part way; the turn can be rewound again. */
  partly?: () => boolean;
  /** Undoes the last rewind. */
  onUndo?: () => Promise<void>;
  /** Unix milliseconds of Goal's next try while it waits out a retry delay or a usage limit; shown under the live retry divider. */
  retryAt?: () => number | null;
  /** Optional handle to the underlying virtual list (used by Omarchy FPS benchmarks). */
  listRef?: (ref: ListRef | undefined) => void;
};

const FADE = 150;
/** Agent text at the app's body and title sizes instead of the text view's own; its code at the small size on the desktop. */
const TEXT = {
  ...markdown,
  root: { fontSize: type.body.size, fontWeight: type.body.weight, lineHeight: type.body.line },
  heading: { fontSize: type.title.size, fontWeight: type.title.weight, lineHeight: type.title.line },
  ...(platform.desktop ? { code: { ...markdown.code, fontSize: type.small.size }, codeBlockCode: { fontSize: type.small.size, lineHeight: type.small.line } } : {}),
} as const;
const PAD_Y = platform.desktop ? space(4) : space(6);
/** Space between the thread's blocks. */
const BLOCK_GAP = platform.desktop ? space(4) : space(5);
/** Rows kept above the viewport, how many more there must be to drop any, and the number of blocks from which they are. */
const KEEP = 200;
const SPARE = 100;
const ROOM = 600;
/** A list scrolled up less than this still follows its end. */
const FOLLOW = space(10);
/** Space between a block's own parts. */
const PART_GAP = platform.desktop ? space(2) : space(3);
const ROW_HEIGHT = platform.desktop ? rows.text : space(8);
/** Each block sits in the column's centered width, which the input card shares. */
const CENTERED = { width: "100%", maxWidth: content, alignSelf: "center" } as const;

/** Opens and closes tool calls; per-item state lives here, since list cells are reused for other items. */
class Toggles {
  readonly open = signal<ReadonlySet<string>>(new Set());
  readonly closing = signal<ReadonlySet<string>>(new Set());
  /** Calls the user just opened, so their details fade in rather than show at once when scrolled back. */
  private fresh = new Set<string>();
  /** Moves per tool call: a newer press takes over and an older step that finds a newer count does nothing. */
  private moves = new Map<string, number>();
  /** Per tool id, the seqs its calls were opened at; a seq stays inside its call's span as updates and older pages widen it. */
  private pins = new Map<string, number[]>();

  keyFor(id: string, first: number, last: number): string {
    const seq = this.pins.get(id)?.find((n) => n >= first && n <= last);
    return `${id}@${seq ?? last}`;
  }

  pin(id: string, seq: number): void {
    this.pins.set(id, [...(this.pins.get(id) ?? []), seq]);
  }

  move(id: string): number {
    const n = (this.moves.get(id) ?? 0) + 1;
    this.moves.set(id, n);
    return n;
  }

  current(id: string, n: number): boolean {
    return this.moves.get(id) === n;
  }

  opened(id: string): void {
    this.move(id);
    this.fresh.add(id);
    this.set("closing", id, false);
    this.set("open", id, true);
  }

  takeFresh(id: string): boolean {
    return this.fresh.delete(id);
  }

  set(which: "open" | "closing", id: string, on: boolean): void {
    const next = new Set(this[which]());
    if (on) next.add(id);
    else next.delete(id);
    this[which].set(next);
  }
}

type BlockOf<K extends Block["type"]> = () => Extract<Block, { type: K }>;
/** A row that chunks from an older page can join into. */
type Joined = Extract<Block, { type: "text" | "thought" }>;
const span = (b: Joined): [number, number] => (b.type === "text" ? [b.from, b.to] : [b.first, b.last]);
/** The steps between replies, which sit closer together. */
const isStep = (type: Row["type"]) => type === "tool" || type === "thought" || type === "consult";

function UserBlock(props: { block: BlockOf<"user">; actions: Omit<MessageActionsProps, "id" | "text" | "turn" | "hovered"> }) {
  const hovered = signal(false);
  return (
    <View onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)} style={{ alignSelf: "flex-end", maxWidth: "80%", alignItems: "flex-end", gap: space(1) }}>
      <View class="bg-muted" selectable style={{ paddingHorizontal: platform.desktop ? space(3) : space(4), paddingVertical: platform.desktop ? space(2) : space(3), borderRadius: space(1) }}>
        <Text class="text-foreground" style={{ fontFamily: token("font-sans"), fontSize: type.body.size, fontWeight: type.bodyStrong.weight, lineHeight: type.body.line }}>
          {props.block().text}
        </Text>
      </View>
      <MessageActions
        id={props.block().key}
        text={() => props.block().text}
        turn={() => props.block().turn}
        hovered={hovered}
        {...props.actions}
      />
    </View>
  );
}

const mono = { fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line } as const;

/** A file path as written, case kept. */
function PathLine(props: { testID: string; path: string }) {
  return (
    <Text testID={props.testID} class="text-muted-foreground" style={{ ...mono, numberOfLines: 1 }}>
      {props.path}
    </Text>
  );
}

/** A tool's text on a muted fill, drawn at once; a clipped text says how many lines it leaves out, above a tail and below a head. */
export function Panel(props: { testID: string; label?: string; clip: Clip }) {
  const note = () => (props.clip.hidden ? <Text class="text-muted-foreground" style={small}>{t(props.clip.from === "tail" ? "flow.tool.earlier" : "flow.tool.more", { n: props.clip.hidden })}</Text> : null);
  return (
    <View testID={props.testID} class="bg-muted" selectable style={{ borderRadius: radius.control, padding: space(2), gap: space(1) }}>
      {props.label ? <Text class="text-muted-foreground" style={small}>{props.label}</Text> : null}
      {props.clip.from === "tail" ? note() : null}
      <Text testID={`${props.testID}:text`} class="text-foreground" style={mono}>
        {props.clip.text}
      </Text>
      {props.clip.from === "head" ? note() : null}
    </View>
  );
}

/** Beside a tool call's title: a finished command's exit code and time, or an edit's added and removed line counts. */
function factsText(f: NonNullable<ToolFacts>): string {
  if (f.type === "diff") return `${t("flow.tool.diff.added").replace("{n}", String(f.added))} ${t("flow.tool.diff.removed").replace("{n}", String(f.removed))}`;
  const time = said(took(f.ms));
  return f.exit === null ? time : `${t("flow.tool.exit", { code: f.exit })} · ${time}`;
}

/** A tool call's input and output: fades in and settles under its row, and fades out before it goes. */
function ToolDetail(props: { tool: () => Tool; at: string; toggles: Toggles }) {
  const id = props.tool().id;
  const at = props.at;
  const fresh = props.toggles.takeFresh(at);
  const opacity = createAnimatedValue(fresh ? 0 : 1);
  if (fresh) reduceMotion() ? opacity.timing(1, { duration: FADE }) : slide(opacity, 1, duration("sheet"));
  let fading = false;
  effect(() => {
    if (!props.toggles.closing().has(at)) {
      if (fading) {
        fading = false;
        slide(opacity, 1, reduceMotion() ? FADE : duration("sheet"));
      }
      return;
    }
    if (fading) return;
    fading = true;
    const n = props.toggles.move(at);
    (reduceMotion() ? opacity.timing(0, { duration: FADE }) : slide(opacity, 0, duration("sheet"))).then(() => {
      if (!props.toggles.current(at, n)) return;
      props.toggles.set("closing", at, false);
      props.toggles.set("open", at, false);
    });
  });
  return (
    <View style={{ gap: PART_GAP, paddingLeft: icon.box + space(2), opacity, translate: reduceMotion() ? undefined : [0, nudge(opacity, -NUDGE / 2)] }}>
      {(() => {
        const view = toolView(props.tool());
        switch (view.type) {
          case "command":
            return [
              <Panel testID={`command:${id}`} label={t("flow.tool.command")} clip={view.command} />,
              view.output !== null ? <Panel testID={`output:${id}`} label={t("flow.tool.output")} clip={view.output} /> : null,
              view.exit !== null ? (
                <Text testID={`exit:${id}`} class={view.exit === 0 ? "text-muted-foreground" : "text-destructive"} style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                  {t("flow.tool.exit", { code: view.exit })}
                </Text>
              ) : null,
            ];
          case "diff":
            return [
              ...view.diffs.map((d, k) => (
                <View style={{ gap: space(1) }}>
                  <PathLine testID={`diff-path:${id}:${k}`} path={d.path} />
                  {"text" in d ? (
                    <Panel testID={`diff:${id}:${k}`} clip={d.text} />
                  ) : (
                    <DiffViewer
                      testID={`diff:${id}:${k}`}
                      label={t("flow.tool.diff", { path: d.path })}
                      titles={[t("flow.tool.diff.before"), t("flow.tool.diff.after")]}
                      before={d.before}
                      after={d.after}
                      counts={[t("flow.tool.diff.added"), t("flow.tool.diff.removed")]}
                      modes={[t("flow.tool.diff.split"), t("flow.tool.diff.unified")]}
                      variant="unified"
                    />
                  )}
                </View>
              )),
              view.output !== null ? <Panel testID={`output:${id}`} label={t("flow.tool.output")} clip={view.output} /> : null,
            ];
          case "result":
            return view.path !== null ? (
              <View style={{ gap: space(1) }}>
                <PathLine testID={`path:${id}`} path={view.path} />
                <Panel testID={`output:${id}`} clip={view.text} />
              </View>
            ) : (
              <Panel testID={`output:${id}`} label={t("flow.tool.results")} clip={view.text} />
            );
          case "raw":
            return [
              view.input !== null ? <Panel testID={`input:${id}`} label={t("flow.tool.input")} clip={view.input} /> : null,
              view.output !== null ? <Panel testID={`output:${id}`} label={t("flow.tool.output")} clip={view.output} /> : null,
            ];
        }
      })()}
    </View>
  );
}

function ToolBlock(props: { block: BlockOf<"tool">; toggles: Toggles; live: () => boolean }) {
  const tool = () => props.block().tool;
  const id = () => tool().id;
  const at = () => props.toggles.keyFor(id(), props.block().first, props.block().last);
  const open = () => props.toggles.open().has(at()) && !props.toggles.closing().has(at());
  const toggle = () => {
    if (!open()) {
      if (!props.toggles.open().has(at())) props.toggles.pin(id(), props.block().last);
      props.toggles.opened(at());
    } else {
      props.toggles.set("closing", at(), true);
    }
  };
  const title = () => toolTitle(tool(), t(`tool.kind.${tool().kind ?? "other"}` as const));
  const status = () => tool().status;
  const facts = computed(() => toolFacts(props.block()));
  const titleText = () => (
    <Text testID={`tool-title:${id()}`} class="text-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line, ...(titleIsCommand(tool()) ? { fontFamily: token("font-mono") } : null) }}>
      {title()}
    </Text>
  );
  return (
    <View style={{ gap: PART_GAP }}>
      <View
        testID={`tool:${id()}`}
        role="button"
        focusable
        accessibilityLabel={title()}
        accessibilityState={{ expanded: open() }}
        onPress={toggle}
        hoverStyle={{ backgroundColor: rowHover() }}
        activeStyle={{ opacity: 0.78 }}
        focusVisibleStyle={{ backgroundColor: rowFocus() }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space(2),
          minHeight: ROW_HEIGHT,
          paddingHorizontal: space(1),
          marginHorizontal: -space(1),
          borderRadius: space(1),
          ...tactile("background-color, opacity"),
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(1) }}>
          <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: open() ? "0deg" : "-90deg" }}>
            <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
          </View>
          <View
            testID={`tool-icon:${id()}`}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}
          >
            <Icon glyph={toolGlyph(tool().kind)} variant="muted" size="small" label={null} />
          </View>
        </View>
        {props.live() && (status() === "pending" || status() === "in_progress") ? <Shimmer testID={`running:${id()}`}>{titleText()}</Shimmer> : titleText()}
        {facts() !== null ? (
          <Text testID={`tool-facts:${id()}`} class="text-muted-foreground" style={{ flexShrink: 0, numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line }}>
            {factsText(facts()!)}
          </Text>
        ) : null}
        {status() === "failed" ? <Icon testID={`failed:${id()}`} glyph="alert" variant="accent" size="small" label={null} /> : null}
      </View>
      <Each of={props.toggles.open().has(at()) ? [at()] : []} key={(k) => k}>
        {(k) => <ToolDetail tool={tool} at={k()} toggles={props.toggles} />}
      </Each>
    </View>
  );
}

function ConsultBlock(props: { block: BlockOf<"consult">; online: () => boolean; onOpen: (role: string) => void }) {
  const role = () => props.block().role;
  const took_ = () => took(props.block().ms);
  return (
    <View
      testID={`consult:${props.block().key}`}
      role="button"
      disabled={!props.online()}
      focusable={props.online()}
      accessibilityLabel={t("flow.consult.open", { role: role() })}
      accessibilityState={{ disabled: !props.online() }}
      onPress={() => props.onOpen(role())}
      hoverStyle={props.online() ? { backgroundColor: rowHover() } : undefined}
      activeStyle={props.online() ? { opacity: 0.78 } : undefined}
      focusVisibleStyle={props.online() ? { backgroundColor: rowFocus() } : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space(2),
        minHeight: ROW_HEIGHT,
        paddingHorizontal: space(1),
        marginHorizontal: -space(1),
        borderRadius: space(1),
        opacity: props.online() ? 1 : dim,
        ...tactile("background-color, opacity"),
      }}
    >
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
        <Icon glyph="arrowUpRight" variant="muted" size="small" label={null} />
      </View>
      <Text class="text-muted-foreground" style={{ numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
        {t("flow.consult", { role: role(), duration: said(took_()) })}
      </Text>
    </View>
  );
}

const said = (d: Took): string => (d.key === "time.seconds" ? t(d.key, d.values) : t(d.key, d.values));

/** The local clock time `at` falls on, as HH:MM. */
const clock = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The live line while Goal waits to try a turn again. */
function RetryWait(props: { at: number }) {
  return (
    <View testID="retry-wait" style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: ROW_HEIGHT, paddingTop: PART_GAP }}>
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
        <Icon glyph="loop" variant="muted" size="small" label={null} />
      </View>
      <Shimmer testID="retry-wait-line">
        <Text class="text-muted-foreground" style={{ flex: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
          {t("flow.retry.waiting", { time: clock(props.at) })}
        </Text>
      </Shimmer>
    </View>
  );
}

/** What the agent thought, set apart from its replies by a rule and italics. */
function ThoughtBlock(props: { block: BlockOf<"thought"> }) {
  return (
    <View testID={props.block().key} selectable style={{ borderLeftWidth: 2, borderColor: token("border"), paddingLeft: space(2) }}>
      <Text class="text-muted-foreground" style={{ ...small, fontStyle: "italic" }}>
        {props.block().text}
      </Text>
    </View>
  );
}

/** The last line while the thread runs, glowing: thinking or working. */
function Working(props: { thinking: () => boolean }) {
  return (
    <View testID="working" style={{ flexDirection: "row", paddingTop: BLOCK_GAP - PART_GAP }}>
      <Shimmer>
        <Text class="text-muted-foreground" style={{ ...smallStrong, numberOfLines: 1 }}>
          {t(props.thinking() ? "flow.work.thinking" : "flow.work.running")}
        </Text>
      </Shimmer>
    </View>
  );
}

const card = { paddingVertical: space(2), gap: space(1) } as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight } as const;
const smallStrong = { ...small, fontWeight: type.smallStrong.weight } as const;
const MARK = 6;

/** One plan step's mark: a check when done, an accent dot (breathing while its turn runs) in progress, a hollow dot pending; it says the state to screen readers. */
function StepMark(props: { testID: string; status: Step["status"]; live: boolean }) {
  return (
    <View testID={props.testID} role="image" accessibilityLabel={t(`flow.plan.step.${props.status}`)} style={{ width: icon.box, height: type.small.line, alignItems: "center", justifyContent: "center" }}>
      {props.status === "completed" ? (
        <Icon glyph="check" variant="muted" size="small" label={null} />
      ) : props.status === "in_progress" ? (
        props.live ? <Breath /> : <View class="bg-accent" style={{ width: MARK, height: MARK, borderRadius: MARK / 2 }} />
      ) : (
        <View style={{ width: MARK, height: MARK, borderRadius: MARK / 2, borderWidth: 1, borderColor: token("muted-foreground") }} />
      )}
    </View>
  );
}

/** The turn's latest plan: its steps with their state and how many are done. */
function PlanCard(props: { block: BlockOf<"plan">; live: () => boolean }) {
  const key = () => props.block().key;
  const steps = () => props.block().steps;
  return (
    <View testID={key()} selectable style={card}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        <Text class="text-foreground" style={{ ...smallStrong, flex: 1 }}>
          {t("flow.plan.title")}
        </Text>
        <Text testID={`${key()}:progress`} class="text-muted-foreground" style={small}>
          {t("flow.plan.progress", { done: steps().filter((s) => s.status === "completed").length, total: steps().length })}
        </Text>
      </View>
      {steps().map((step, k) => (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space(2) }}>
          <StepMark testID={`${key()}:step:${k}`} status={step.status} live={props.live()} />
          <Text
            class={step.status === "completed" ? "text-muted-foreground" : "text-foreground"}
            style={{ ...(step.status === "in_progress" ? smallStrong : small), flex: 1, minWidth: 0, textDecorationLine: step.status === "completed" ? "line-through" : undefined }}
          >
            {step.content}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** A line with a leading icon: Goal done, or an error with its raw detail under it. */
function NoteRow(props: { testID: string; glyph: "check" | "alert"; title: string; detail: string | null }) {
  return (
    <View testID={props.testID} selectable style={{ gap: space(1) }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: ROW_HEIGHT }}>
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph={props.glyph} variant="accent" size="small" label={null} />
        </View>
        <Text class="text-foreground" style={{ ...smallStrong, flex: 1 }}>
          {props.title}
        </Text>
      </View>
      {props.detail ? (
        <Text testID={`${props.testID}:detail`} class="text-muted-foreground" style={{ ...small, paddingLeft: icon.box + space(2) }}>
          {props.detail}
        </Text>
      ) : null}
    </View>
  );
}

/** A finished turn's file changes: the files read, its error, or none to show. */
type Changed = { files: readonly DiffFile[] } | { error: FilesError } | null;

const count = (key: "files.diff.added" | "files.diff.removed", n: number) => t(key).replace("{n}", String(n));

/** A file's diff as text with its signs, its notes first, a line ending in CRLF marked as the files view marks it. */
const diffText = (file: DiffFile) => [...file.notes, ...file.lines.map((l) => (l.sign === "@" || l.sign === "\\" ? l.text : l.sign + l.text) + (l.crlf ? "␍" : ""))].join("\n");

/** The files a finished turn changed with their added and removed lines; a file opens to its diff. It fades in once when its read lands, from its first layout, as a list cell draws nothing it animates before. */
function ChangesCard(props: { row: () => Changes; changed: () => Changed; fresh: boolean; isOpen: (path: string) => boolean; onToggle: (path: string) => void }) {
  let fresh = props.fresh;
  const shown = createAnimatedValue(fresh ? 0 : 1);
  const arrive = () => {
    if (!fresh) return;
    fresh = false;
    void (reduceMotion() ? shown.timing(1, { duration: FADE }) : slide(shown, 1, duration("sheet")));
  };
  const key = () => props.row().key;
  const turn = () => props.row().turn;
  return (
    <View testID={key()} onLayout={arrive} style={{ ...card, opacity: shown, translate: reduceMotion() ? undefined : [0, nudge(shown, NUDGE / 2)] }}>
      {(() => {
        const changed = props.changed();
        if (!changed) return null;
        if ("error" in changed) return <NoteRow testID={`${key()}:error`} glyph="alert" title={t(changed.error.key)} detail={changed.error.raw} />;
        const files = changed.files;
        return [
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
            <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
              <Icon glyph="edit" variant="muted" size="small" label={null} />
            </View>
            <Text testID={`${key()}:title`} class="text-foreground" style={{ ...smallStrong, flex: 1 }}>
              {t(files.length === 1 ? "flow.changes.title.one" : "flow.changes.title.other", { n: files.length })}
            </Text>
            <Text class="text-accent" style={small}>
              {count("files.diff.added", files.reduce((n, f) => n + f.added, 0))}
            </Text>
            <Text class="text-muted-foreground" style={small}>
              {count("files.diff.removed", files.reduce((n, f) => n + f.removed, 0))}
            </Text>
          </View>,
          ...files.map((file) => {
            const open = () => props.isOpen(file.path);
            return (
              <View style={{ gap: space(1) }}>
                <View
                  testID={`changes-file:${turn()}:${file.path}`}
                  role="button"
                  focusable
                  accessibilityLabel={file.path}
                  accessibilityState={{ expanded: open() }}
                  onPress={() => props.onToggle(file.path)}
                  hoverStyle={{ backgroundColor: rowHover() }}
                  activeStyle={{ opacity: 0.78 }}
                  focusVisibleStyle={{ backgroundColor: rowFocus() }}
                  style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: ROW_HEIGHT, paddingHorizontal: space(1), marginHorizontal: -space(1), borderRadius: radius.control, ...tactile("background-color, opacity") }}
                >
                  <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: open() ? "0deg" : "-90deg" }}>
                    <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
                  </View>
                  <Text class="text-foreground" style={{ ...mono, flex: 1, minWidth: 0, numberOfLines: 1 }}>
                    {file.path}
                  </Text>
                  {file.added > 0 ? <Text class="text-accent" style={small}>{count("files.diff.added", file.added)}</Text> : null}
                  {file.removed > 0 ? <Text class="text-muted-foreground" style={small}>{count("files.diff.removed", file.removed)}</Text> : null}
                </View>
                {open() ? <Panel testID={`changes-diff:${turn()}:${file.path}`} clip={clip(diffText(file), "head")} /> : null}
              </View>
            );
          }),
        ];
      })()}
    </View>
  );
}

function StuckFooter(props: { events: () => readonly ThreadEvent[]; canContinue: () => boolean; onContinue: () => void }) {
  const opacity = createAnimatedValue(0);
  reduceMotion() ? opacity.timing(1, { duration: FADE }) : slide(opacity, 1, duration("sheet"));
  const reason = () => {
    const r = stuckReason(props.events());
    if (!r) console.warn("flow: stuck session without an error event");
    return r ?? { key: "flow.stuck.failed", detail: null };
  };
  return (
    <View testID="stuck" style={{ gap: PART_GAP, paddingTop: platform.desktop ? space(3) : space(4), opacity }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph="alert" variant="accent" size="small" label={null} />
        </View>
        <Text testID="stuck-reason" class="text-foreground" style={{ flex: 1, fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
          {t(reason().key)}
        </Text>
      </View>
      {reason().detail ? (
        <Text testID="stuck-detail" class="text-muted-foreground" style={{ paddingLeft: icon.box + space(2), fontSize: type.small.size, fontWeight: type.small.weight, lineHeight: type.small.line }}>
          {reason().detail!}
        </Text>
      ) : null}
      <View style={{ paddingLeft: icon.box + space(2), flexDirection: "row" }}>
        <ActionKey testID="continue" label={t("flow.continue")} disabled={!props.canContinue()} onPress={props.onContinue} />
      </View>
    </View>
  );
}

/** The selected thread's events in a virtual list, only its tool calls folded (A109), that opens at the end, reads older pages near the top, and ends with what runs now, or the stuck reason and Continue. */
export function Flow(props: FlowProps) {
  const toggles = new Toggles();
  const cache = new BlockCache();
  let from: readonly Block[] = [];
  let drawn: Row[] = [];
  const all = computed(() => {
    const events = props.events();
    const head = props.head?.();
    const list = cache.update(events, head);
    if (list !== from) [from, drawn] = [list, turnRows(list, drawn, head)];
    return drawn;
  });
  /** Each finished turn's changes as read, by row key; a row without an entry is not read yet. */
  const diffs = signal<ReadonlyMap<string, Changed>>(new Map());
  /** Changes rows whose read landed and that have not been drawn since, so they fade in once. */
  const landed = new Set<string>();
  const openFiles = signal<ReadonlySet<string>>(new Set());
  /** The rows shown: a changes row once its read found files or failed; when stuck, not the error the footer shows. */
  const items = computed(() => {
    const read = diffs();
    const hidden = props.status() === "stuck" ? stuckReason(props.events())?.seq : undefined;
    return all().filter((r) => {
      if (r.type === "changes") {
        const c = read.get(r.key);
        return !!c && ("error" in c || c.files.length > 0);
      }
      return !(r.type === "error" && r.last === hidden);
    });
  });
  const last = computed(() => items()[items().length - 1]?.key);
  /** The thread runs: the session's status on the main thread; on a Worker thread its latest status event, or running when none is loaded, since a Worker turn's end status is always on the newest page. */
  const running = computed(() => {
    all();
    return (props.status() ?? cache.status ?? "running") === "running";
  });
  const active = computed(() => props.online() && running());
  /** Where the latest turn starts. */
  const latest = computed(() => items().findLastIndex((r) => r.type === "user" || r.type === "retry"));
  /** Row `k` is in the turn that runs now. */
  const inLive = (k: number) => active() && k >= latest();
  /** Turns Core said have no checkpoint to rewind to. */
  const lacking = signal<ReadonlySet<number>>(new Set());
  /** The rewound turn's first message carries the note and the undo. */
  const rewoundKey = computed(() => {
    const turn = props.rewound?.() ?? null;
    return turn === null ? null : (all().find((r) => r.type === "user" && r.turn === turn)?.key ?? null);
  });
  const rewindable = (turn: number | null) => turn !== null && props.checkpoints?.() === true && !lacking().has(turn) && (props.rewound?.() !== turn || props.partly?.() === true);
  const rewind = async (turn: number) => {
    try {
      await props.onRewind!(turn);
    } catch (err) {
      if (err instanceof Failed && err.failure.kind === "no_checkpoint") lacking.set(new Set(lacking()).add(turn));
      throw err;
    }
  };
  /** The read queued or done for each changes row, by its key; one skipped while Core is away leaves the map, as does one whose turn is dropped, so a read queued for it before finds another in its place. */
  const asked = new Map<string, symbol>();
  /** Rows whose checkpoint was missing while the thread ran, read once more when it is idle and every checkpoint exists. */
  const later = new Set<string>();
  /** Rows whose read failed without a reply that stays (files, no git, too large), read again on reconnecting. */
  const failed = new Set<string>();
  /** Bumped when a read is deferred, so a thread that went idle while it was on the way queues it again. */
  const again = signal(0);
  let reads = Promise.resolve();
  let gone = false;
  cleanup(() => (gone = true));
  /** Reads a turn's changes; a directory without git, or a turn without a checkpoint once the thread is idle, has none to show; other failures show on the card with Core's words. */
  const readChanges = async (row: Changes, id: symbol, read: (turn: number) => Promise<string>) => {
    if (gone || asked.get(row.key) !== id) return;
    if (!props.online()) return void asked.delete(row.key);
    const idle = !running();
    let got: Changed;
    try {
      got = { files: parseUnifiedDiff(await read(row.turn)) };
    } catch (err) {
      if (gone || asked.get(row.key) !== id) return;
      const kind = err instanceof Failed ? err.failure.kind : null;
      if (kind === "no_checkpoint" && !idle) {
        console.info(`flow: turn ${row.turn} has no next checkpoint yet; read again when the thread is idle`);
        later.add(row.key);
        asked.delete(row.key);
        return void again.set(again() + 1);
      }
      if (kind === "no_git" || kind === "no_checkpoint") {
        console.info(`flow: turn ${row.turn} has no changes to show: ${kind}`);
        got = null;
      } else {
        console.error(`flow: reading the changes of turn ${row.turn} failed: ${err}`);
        if (kind !== "too_large") failed.add(row.key);
        got = { error: { key: toFilesError(err, "diff").key, raw: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (gone || asked.get(row.key) !== id) return;
    landed.add(row.key);
    diffs.set(new Map(diffs()).set(row.key, got));
  };
  let connected = props.online();
  /** Reads each turn's changes once it ended (the thread is idle, or a later turn shows agent output), one at a time, while Core is connected; failed reads go again on reconnecting. */
  effect(() => {
    const read = props.turnDiff;
    const list = all();
    const online = props.online();
    again();
    if (online && !connected) {
      for (const key of failed) asked.delete(key);
      failed.clear();
    }
    connected = online;
    if (!read || !online) return;
    const idle = !running();
    for (const r of list) {
      if (r.type !== "changes" || asked.has(r.key) || !(idle || (r.settled && !later.has(r.key)))) continue;
      later.delete(r.key);
      const id = Symbol(r.key);
      asked.set(r.key, id);
      reads = reads.then(() => readChanges(r, id, read));
    }
  });
  let list: ListRef | undefined;
  let reading = false;
  /** The list reached its start while Core was away (a running read checks the reach itself). */
  let missed = false;
  /** The last row has been laid out, so the list has opened at its end; before that it passes its start on the way there and reports approaching it, so reads wait for it. */
  let laid = false;
  /** A read Flow starts itself waits for a row that has a cell but no layout yet; the next row laid out asks again. */
  let unsettled = false;
  /** The viewport starts less than one viewport below the thread's top, the same reach as `onLoadMoreAtStart`; asked after a page arrived, when the list holds its place. */
  const near = async () => {
    const at = await list?.measureScrollPosition();
    if (!at || at.index > 0) return null;
    const box = await list?.measure();
    return box && at.offset < box.bounds.size.height ? `row 0 at ${at.offset} of a ${box.bounds.size.height} viewport` : null;
  };
  /** Every row is laid out and together they are shorter than the viewport, so the list cannot scroll and never approaches its start; the list's position plays no part, since on opening it passes the top on its way to the end. */
  const short = async () => {
    const box = await list?.measure();
    if (!box) return null;
    let sum = 0;
    for (const row of items()) {
      const cell = cells.find((c) => c.key() === row.key);
      if (!cell) return null;
      const h = cell.laid ? (await cell.ref?.measure())?.bounds.size.height : undefined;
      if (h === undefined) {
        unsettled = true;
        console.info(`flow: row ${row.key} is not laid out yet; the content is measured again when it is`);
        return null;
      }
      sum += h;
      if (sum >= box.bounds.size.height) return null;
    }
    return `all ${items().length} rows take ${sum} of a ${box.bounds.size.height} viewport`;
  };
  const cells: { ref?: ViewRef; key: () => string; laid: boolean }[] = [];
  /** A row's height as laid out now; null when no cell shows it. */
  const height = async (key: string) => {
    const cell = cells.find((c) => c.key() === key);
    return (await cell?.ref?.measure())?.bounds.size.height ?? null;
  };
  /** The list stands within the reach it follows its end from, as of its last scroll; so does one still opening there. */
  let following = true;
  const atEnd = () => !laid || following;
  props.readers?.add(atEnd);
  cleanup(() => props.readers?.delete(atEnd));
  /** An older page's text joined into the first row, which has a new key and grew at its top, so scroll back to what was shown: `offset` into that row's old text, `h0` high, or into the first of `rows`, those from the viewport's start on; when a call begun on that page took it in, the next one left starts the viewport. */
  const keep = async (head: Joined, rows: readonly string[], offset: number, h0: number | null) => {
    const at = span(head)[0];
    const k = items().findIndex((b) => b.type === head.type && span(b as Joined)[0] < at && span(b as Joined)[1] >= at);
    if (k < 0) return;
    if (rows[0] !== head.key) {
      const back = () => {
        const index = new Map(items().map((b, i) => [b.key, i]));
        const row = rows.find((key) => index.has(key));
        if (row !== undefined) list?.scrollToIndex({ index: index.get(row)!, viewOffset: row === rows[0] ? -offset : 0, animated: false });
      };
      back();
      // The joined row above has its real height by now.
      await list?.measureScrollPosition();
      return back();
    }
    if (h0 === null) return console.warn(`flow: row ${rows[0]} had no cell; position not kept`);
    list?.scrollToIndex({ index: k, viewOffset: -offset, animated: false });
    await list?.measureScrollPosition();
    const h1 = await height(items()[k].key);
    if (h1 === null) return console.warn(`flow: no cell for joined row ${items()[k].key}; position not kept`);
    list?.scrollToIndex({ index: k, viewOffset: -(offset + h1 - h0), animated: false });
  };
  /** Events are held and none shows a row, as when all belong to a call begun above them, so there is nothing to lay out or scroll. */
  const bare = () => items().length === 0 && props.events().length > 0;
  /** Reads a page when nothing shows, when the list approaches its start, or when the content is too short to scroll, then more while the viewport stays in reach of the top; asked again when rows are laid out and on reconnecting. */
  const pull = async (approached = false) => {
    const opened = laid;
    if (approached && !laid) console.info("flow: the list passed its start while opening at its end; not read");
    if (gone || (!laid && !bare()) || !props.online() || reading) {
      missed ||= approached && laid && !props.online();
      if (missed) console.info("flow: reached the start while Core is away; read once it is back");
      return;
    }
    reading = true;
    try {
      const asked = approached || missed;
      const start = props.events()[0]?.seq;
      missed = false;
      for (let read = asked; !gone && props.online() && props.more(); read = false) {
        const why = read ? (approached ? "the list approached its start" : "the start was reached while away") : bare() ? "no event held shows a row" : !opened ? null : await (asked || props.events()[0]?.seq !== start ? near() : short());
        if (!why || gone) return;
        console.info(`flow: reading an older page: ${why}`);
        const first = props.events()[0]?.seq;
        let at: Awaited<ReturnType<ListRef["measureScrollPosition"]>> | undefined;
        let head: Joined | undefined;
        let rows: string[] = [];
        let h0: number | null = null;
        // Measured once the page arrives, so a scroll made while it was on the way is what stays in place.
        await props.onOlder(async () => {
          if (gone) return;
          at = await list?.measureScrollPosition();
          const first = items()[0];
          head = first?.type === "text" || first?.type === "thought" ? first : undefined;
          rows = at ? items().slice(at.index).map((b) => b.key) : [];
          h0 = head && rows[0] === head.key ? await height(head.key) : null;
        });
        if (gone || props.events()[0]?.seq === first) return;
        if (at && head && rows.length > 0) await keep(head, rows, at.offset, h0);
      }
    } finally {
      reading = false;
      if ((missed || !opened) && laid && props.online() && !gone) void pull();
      void tidy();
    }
  };
  let tidying = false;
  /** Drops what lies more than `KEEP` rows above the viewport once the thread has `ROOM` blocks, so one that runs for days stays as light as a new one. Asked on new events, on scrolling and after a page. */
  const tidy = async () => {
    if (tidying || reading || gone || !laid || !props.onTrim || from.length < ROOM) return;
    tidying = true;
    try {
      const at = await list?.measureScrollPosition();
      if (gone || reading || !at || at.index < KEEP + SPARE) return;
      const seq = trimAt(from, items(), at.index - KEEP);
      if (seq === null) return;
      props.onTrim(seq);
      forget();
    } catch (err) {
      console.warn(`flow: dropping the rows far above the viewport failed; tried again on the next event or scroll: ${err}`);
    } finally {
      tidying = false;
    }
  };
  /** Lets go of the changes read for turns no longer held; a page read back asks for them again. */
  const forget = () => {
    const held = new Set(all().map((r) => r.key));
    diffs.set(new Map([...diffs()].filter(([key]) => held.has(key))));
    for (const keys of [asked, later, failed, landed]) for (const key of keys.keys()) if (!held.has(key)) keys.delete(key);
  };
  effect(() => {
    all();
    void untracked(tidy);
  });
  effect(() => {
    if (bare() && props.more() && props.online()) void untracked(() => pull());
  });
  let was = props.online();
  effect(() => {
    const now = props.online();
    if (now && !was) void pull();
    was = now;
  });
  return (
    <List
      ref={(r) => {
        list = r;
        props.listRef?.(r);
      }}
      testID="flow"
      class="flex-1"
      each={items()}
      keyExtractor={(block) => block.key}
      initialScrollAtEnd
      alignment="bottom"
      // Not `animated`: rows that keep coming outrun the animation, and the list then stops following its end.
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: FOLLOW }}
      onScroll={(e) => {
        following = e.offset.y + e.size.height >= e.contentSize.height - FOLLOW;
        void tidy();
      }}
      onLoadMoreAtStart={() => {
        console.info("flow: the list approached its start");
        void pull(true);
      }}
      contentStyle={{ paddingHorizontal: columnPadX(windowSize().width), paddingVertical: PAD_Y, gap: PART_GAP }}
      footer={() => (
        <View style={CENTERED}>
          {active() && props.retryAt?.() == null ? <Working thinking={() => items().at(-1)?.type === "thought"} /> : null}
          {props.status() === "stuck" ? (
            <StuckFooter events={props.events} canContinue={() => (props.canContinue ? props.canContinue() : props.online())} onContinue={props.onContinue} />
          ) : null}
        </View>
      )}
    >
      {(block, index) => {
        const kind = computed(() => block().type);
        const cell: (typeof cells)[number] = { key: () => block().key, laid: false };
        cells.push(cell);
        cleanup(() => cells.splice(cells.indexOf(cell), 1));
        // A reused cell reports no layout when its height stays the same, so taking the last row counts as well.
        effect(() => {
          if (index() !== items().length - 1 || laid || !cell.laid) return;
          laid = true;
          void untracked(() => pull());
        });
        return (
          <View
            ref={(r) => (cell.ref = r)}
            testID={`block:${block().key}`}
            style={{ ...CENTERED, paddingTop: isStep(kind()) ? 0 : BLOCK_GAP - PART_GAP }}
            onLayout={() => {
              cell.laid = true;
              const opened = !laid && index() === items().length - 1;
              laid ||= opened;
              if (!opened && !unsettled && (index() > 0 || !laid)) return;
              unsettled = false;
              void pull();
            }}
          >
            {kind() === "user" ? <UserBlock block={block as () => Extract<Row, { type: "user" }>} actions={{ online: props.online, running, onEdit: props.onEdit, onRewind: props.onRewind && rewind, rewindable: () => rewindable((block() as Extract<Row, { type: "user" }>).turn), onUndo: props.onUndo, rewound: () => rewoundKey() === block().key, partly: () => props.partly?.() === true }} /> : null}
            {kind() === "text" ? (
              <TextView
                testID={`text:${block().key}`}
                markdown={(block() as Extract<Row, { type: "text" }>).text}
                options={{ streaming: props.online() && props.status() === "running" && block().key === last() }}
                selectable
                styles={TEXT}
              />
            ) : null}
            {kind() === "retry" && index() > 0 ? <View testID={block().key} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 1, backgroundColor: token("border") }} /> : null}
            {kind() === "retry" && inLive(index()) && props.retryAt?.() != null ? <RetryWait at={props.retryAt!()!} /> : null}
            {kind() === "plan" ? <PlanCard block={block as BlockOf<"plan">} live={() => inLive(index())} /> : null}
            {kind() === "done" ? <NoteRow testID={block().key} glyph="check" title={t("flow.status.done")} detail={null} /> : null}
            {kind() === "error" ? (
              <NoteRow testID={block().key} glyph="alert" title={t((block() as Extract<Row, { type: "error" }>).reason.key)} detail={(block() as Extract<Row, { type: "error" }>).reason.detail} />
            ) : null}
            {kind() === "changes" ? (
              <ChangesCard
                row={block as () => Changes}
                changed={() => diffs().get(block().key) ?? null}
                fresh={landed.delete(block().key)}
                isOpen={(path) => openFiles().has(`${block().key}\n${path}`)}
                onToggle={(path) => {
                  const id = `${block().key}\n${path}`;
                  const next = new Set(openFiles());
                  if (!next.delete(id)) next.add(id);
                  openFiles.set(next);
                }}
              />
            ) : null}
            {kind() === "tool" ? <ToolBlock block={block as BlockOf<"tool">} toggles={toggles} live={() => inLive(index())} /> : null}
            {kind() === "thought" ? <ThoughtBlock block={block as BlockOf<"thought">} /> : null}
            {kind() === "consult" ? <ConsultBlock block={block as BlockOf<"consult">} online={props.online} onOpen={props.onOpen} /> : null}
          </View>
        );
      }}
    </List>
  );
}
