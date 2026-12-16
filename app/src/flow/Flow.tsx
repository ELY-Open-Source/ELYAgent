import { computed, createAnimatedValue, effect, platform, reduceMotion, signal, Text, token, untracked, View, windowSize, type ListRef, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import type { Status } from "../protocol/Status";
import type { Tool } from "../protocol/Tool";
import { ActionKey, rowFocus, rowHover } from "../settings/controls";
import { DiffViewer, Icon, List, TextView } from "../ui/kit";
import { Shimmer } from "../ui/running";
import { duration, NUDGE, nudge, slide, tactile } from "../ui/motion";
import { columnPadX, content, dim, icon, radius, row as rows, space, type } from "../ui/tokens";
import { BlockCache, duration as took, lastSeq, rows as turnRows, stuckReason, toolGlyph, toolTitle, toolView, workCounts, type Block, type Clip, type Done, type Row, type Took, type Work } from "./model";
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
  /** Reads the page before the first event; resolves when the read ends, whatever its result. */
  onOlder: () => Promise<void>;
  /** The thread has events before the first one held. */
  more: () => boolean;
  /** Optional handle to the underlying virtual list (used by Omarchy FPS benchmarks). */
  listRef?: (ref: ListRef | undefined) => void;
};

const FADE = 150;
/** Agent text at the app's body and title sizes instead of the text view's own; its code at the small size on the desktop. */
const TEXT = {
  root: { fontSize: type.body.size, fontWeight: type.body.weight, lineHeight: type.body.line },
  heading: { fontSize: type.title.size, fontWeight: type.title.weight, lineHeight: type.title.line },
  ...(platform.desktop ? { code: { fontSize: type.small.size }, codeBlockCode: { fontSize: type.small.size, lineHeight: type.small.line } } : {}),
} as const;
const PAD_Y = platform.desktop ? space(4) : space(6);
/** Space between the thread's blocks. */
const BLOCK_GAP = platform.desktop ? space(4) : space(5);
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

function UserBlock(props: { block: BlockOf<"user"> }) {
  return (
    <View class="bg-muted" selectable style={{ alignSelf: "flex-end", maxWidth: "80%", paddingHorizontal: platform.desktop ? space(3) : space(4), paddingVertical: platform.desktop ? space(2) : space(3), borderRadius: space(1) }}>
      <Text class="text-foreground" style={{ fontSize: type.body.size, fontWeight: type.bodyStrong.weight, lineHeight: type.body.line }}>
        {props.block().text}
      </Text>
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

/** A tool's text in a framed panel, drawn at once; a clipped text says how many lines it leaves out, above a tail and below a head. */
function Panel(props: { testID: string; label?: string; clip: Clip }) {
  const note = () => (props.clip.hidden ? <Text class="text-muted-foreground" style={mono}>{t(props.clip.from === "tail" ? "flow.tool.earlier" : "flow.tool.more", { n: props.clip.hidden })}</Text> : null);
  return (
    <View testID={props.testID} class="bg-card" selectable style={{ borderWidth: 1, borderColor: token("border"), borderRadius: radius.control, padding: space(2), gap: space(1) }}>
      {props.label ? <Text class="text-muted-foreground" style={{ ...mono, fontWeight: type.smallStrong.weight }}>{props.label}</Text> : null}
      {props.clip.from === "tail" ? note() : null}
      <Text testID={`${props.testID}:text`} class="text-foreground" style={mono}>
        {props.clip.text}
      </Text>
      {props.clip.from === "head" ? note() : null}
    </View>
  );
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
                <Text testID={`exit:${id}`} class="text-destructive" style={{ fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line }}>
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
  const titleText = () => (
    <Text testID={`tool-title:${id()}`} class="text-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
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
        {status() === "failed" ? <Icon testID={`failed:${id()}`} glyph="alert" variant="accent" size="small" label={null} /> : null}
      </View>
      {props.toggles.open().has(at()) ? <ToolDetail tool={tool} at={at()} toggles={props.toggles} /> : null}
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
      <Text class="text-muted-foreground" style={{ numberOfLines: 1, fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
        {t("flow.consult", { role: role(), duration: said(took_()) })}
      </Text>
    </View>
  );
}

const said = (d: Took): string => (d.key === "time.seconds" ? t(d.key, d.values) : t(d.key, d.values));

/** What a live turn does now: the title of the tool call with the latest event, thinking, or working. */
function nowDoing(work: Work): string {
  const last = work.items.reduce((a, b) => (lastSeq(b) > lastSeq(a) ? b : a));
  if (last?.type === "tool") return toolTitle(last.tool, t(`tool.kind.${last.tool.kind ?? "other"}` as const));
  return last?.type === "thought" ? t("flow.work.thinking") : t("flow.work.running");
}

/** A finished turn's summary: how long it worked, its tool calls by kind, thoughts and failures. */
function summary(work: Work): string {
  const parts = workCounts(work.items).map((c) => t(`${c.key}.${c.n === 1 ? "one" : "other"}` as "flow.work.read.one", { n: c.n }));
  return (work.start === null ? parts : [t("flow.work.done", { duration: said(took(work.end - work.start)) }), ...parts]).join(" · ");
}

/** One item of a turn's work. */
function WorkItem(props: { item: () => Done; toggles: Toggles; live: () => boolean; online: () => boolean; onOpen: (role: string) => void }) {
  const kind = untracked(() => props.item().type);
  if (kind === "tool") return <ToolBlock block={props.item as BlockOf<"tool">} toggles={props.toggles} live={props.live} />;
  if (kind === "consult") return <ConsultBlock block={props.item as BlockOf<"consult">} online={props.online} onOpen={props.onOpen} />;
  const text = () => (props.item() as Extract<Block, { type: "text" | "thought" }>).text;
  if (kind === "thought") {
    return (
      <View testID={`thought:${props.item().key}`} selectable>
        <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
          {text()}
        </Text>
      </View>
    );
  }
  return <TextView testID={`text:${props.item().key}`} markdown={text()} selectable styles={TEXT} />;
}

/** A turn's tool calls, thoughts and the text between them under one line (A55, Lody): live it shows what runs now and glows; done it sums the turn up. A turn without a reply opens on its own. */
function WorkBlock(props: {
  work: () => Work;
  live: () => boolean;
  open: () => boolean;
  fresh: () => boolean;
  onToggle: () => void;
  toggles: Toggles;
  online: () => boolean;
  onOpen: (role: string) => void;
}) {
  const key = () => props.work().key;
  const failed = () => props.work().items.some((b) => b.type === "tool" && b.tool.status === "failed");
  const line = () => (props.live() ? nowDoing(props.work()) : summary(props.work()));
  const lineText = () => (
    <Text testID={`work-line:${key()}`} class="text-muted-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
      {line()}
    </Text>
  );
  return (
    <View testID={key()} style={{ gap: PART_GAP }}>
      <View
        testID={`${key()}:toggle`}
        role="button"
        focusable
        accessibilityLabel={line()}
        accessibilityState={{ expanded: props.open() }}
        onPress={props.onToggle}
        hoverStyle={{ backgroundColor: rowHover() }}
        activeStyle={{ opacity: 0.78 }}
        focusVisibleStyle={{ backgroundColor: rowFocus() }}
        style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: ROW_HEIGHT, paddingHorizontal: space(1), marginHorizontal: -space(1), borderRadius: space(1), ...tactile("background-color, opacity") }}
      >
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: props.open() ? "0deg" : "-90deg" }}>
          <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
        </View>
        {props.live() ? <Shimmer testID={`working:${key()}`}>{lineText()}</Shimmer> : lineText()}
        {failed() ? <Icon testID={`work-failed:${key()}`} glyph="alert" variant="accent" size="small" label={null} /> : null}
      </View>
      {props.open() ? <WorkItems work={props.work} fresh={props.fresh()} toggles={props.toggles} live={props.live} online={props.online} onOpen={props.onOpen} /> : null}
    </View>
  );
}

/** A work row's items, fading in with a small settle when the user opens them (A54); shown at once when the row is drawn open. */
function WorkItems(props: { work: () => Work; fresh: boolean; toggles: Toggles; live: () => boolean; online: () => boolean; onOpen: (role: string) => void }) {
  const fresh = props.fresh;
  const shown = createAnimatedValue(fresh ? 0 : 1);
  if (fresh) void (reduceMotion() ? shown.timing(1, { duration: FADE }) : slide(shown, 1, duration("sheet")));
  return (
    <View testID={`${props.work().key}:items`} style={{ gap: PART_GAP, paddingLeft: icon.box + space(2), opacity: shown, translate: reduceMotion() ? undefined : [0, nudge(shown, -NUDGE / 2)] }}>
      <Each of={props.work().items} key={(b) => b.key}>
        {(item) => <WorkItem item={item} toggles={props.toggles} live={props.live} online={props.online} onOpen={props.onOpen} />}
      </Each>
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
        <ActionKey testID="continue" label={t("flow.continue")} variant="primary" disabled={!props.canContinue()} onPress={props.onContinue} />
      </View>
    </View>
  );
}

/** The selected thread's events as user messages, replies and each turn's work in a virtual list that opens at the end, reads older pages near the top, and ends with the stuck reason and Continue. */
export function Flow(props: FlowProps) {
  const toggles = new Toggles();
  const cache = new BlockCache();
  let from: readonly Block[] = [];
  let drawn: Row[] = [];
  const items = computed(() => {
    const list = cache.update(props.events());
    if (list !== from) [from, drawn] = [list, turnRows(list, drawn)];
    return drawn;
  });
  const last = computed(() => items()[items().length - 1]?.key);
  /** The thread runs: the session's status on the main thread; on a Worker thread its latest status event, or running when none is loaded, since a Worker turn's end status is always on the newest page. */
  const running = () => (props.status() ?? props.events().findLast((e) => e.type === "status")?.status ?? "running") === "running";
  /** The work row of the turn that runs now; none when the thread is idle or Core is away. */
  const live = computed(() => {
    if (!props.online() || !running()) return null;
    const list = items();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].type === "user") return null;
      if (list[i].type === "work") return list[i].key;
    }
    return null;
  });
  /** Work rows the user opened or closed, each by a seq inside its span, which only widens as events append and older pages arrive; the rest open when their turn ended without a reply. */
  const chosen = signal<readonly { seq: number; open: boolean }[]>([]);
  const choice = (work: Work) => chosen().find((c) => c.seq >= work.first && c.seq <= work.last);
  const workOpen = (work: Work) => choice(work)?.open ?? (live() !== work.key && !work.answered);
  /** A seq inside the work row the user just opened, whose items fade in once. */
  let opening: number | null = null;
  const toggleWork = (work: Work) => {
    const open = !workOpen(work);
    opening = open ? work.last : null;
    chosen.set([...chosen().filter((c) => c !== choice(work)), { seq: work.last, open }]);
  };
  const takeFresh = (work: Work) => {
    const hit = opening !== null && opening >= work.first && opening <= work.last;
    if (hit) opening = null;
    return hit;
  };
  let list: ListRef | undefined;
  let reading = false;
  /** The first row has its real size; before that the list measures by estimates and every row looks near the top. */
  let laid = false;
  /** The viewport starts less than one viewport below the thread's top, the same reach as `onLoadMoreAtStart`. */
  const near = async () => {
    const at = await list?.measureScrollPosition();
    if (!at || at.index > 0) return false;
    const box = await list?.measure();
    return !!box && at.offset < box.bounds.size.height;
  };
  const cells: { ref?: ViewRef; key: () => string }[] = [];
  /** A row's height as laid out now; null when no cell shows it. */
  const height = async (key: string) => {
    const cell = cells.find((c) => c.key() === key);
    return (await cell?.ref?.measure())?.bounds.size.height ?? null;
  };
  /** An older page's text joined into the row the viewport started in: that row has a new key and grew at its top, so scroll back to the text that was shown. */
  const keep = async (head: Extract<Row, { type: "text" }>, offset: number, h0: number) => {
    const k = items().findIndex((b) => b.type === "text" && b.from < head.from && b.to >= head.from);
    if (k < 0) return;
    await list?.measureScrollPosition();
    const h1 = await height(items()[k].key);
    if (h1 === null) return console.warn(`flow: no cell for joined row ${items()[k].key}; position not kept`);
    list?.scrollToIndex({ index: k, viewOffset: -(offset + h1 - h0), animated: false });
  };
  /** Reads a page when the list approaches its start, then more while the viewport stays in reach of the top or the first row is a turn's work without its user message; asked again when the first row is laid out and on reconnecting. */
  const pull = async (approached = false) => {
    if (!laid || !props.online() || reading) return;
    reading = true;
    try {
      for (let read = approached; props.online() && props.more() && (read || items()[0]?.type === "work" || (await near())); read = false) {
        const first = props.events()[0]?.seq;
        const at = await list?.measureScrollPosition();
        const head = items()[0];
        const h0 = at?.index === 0 && head?.type === "text" ? await height(head.key) : null;
        await props.onOlder();
        if (props.events()[0]?.seq === first) return;
        if (at && h0 !== null && head.type === "text") await keep(head, at.offset, h0);
      }
    } finally {
      reading = false;
    }
  };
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
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: space(10), animated: !reduceMotion() }}
      onLoadMoreAtStart={() => void pull(true)}
      contentStyle={{ paddingHorizontal: columnPadX(windowSize().width), paddingVertical: PAD_Y, gap: BLOCK_GAP }}
      footer={() => (
        <View style={CENTERED}>
          {props.status() === "stuck" ? (
            <StuckFooter events={props.events} canContinue={() => (props.canContinue ? props.canContinue() : props.online())} onContinue={props.onContinue} />
          ) : null}
        </View>
      )}
    >
      {(block, index) => {
        const kind = computed(() => block().type);
        const cell: (typeof cells)[number] = { key: () => block().key };
        cells.push(cell);
        return (
          <View
            ref={(r) => (cell.ref = r)}
            testID={`block:${block().key}`}
            style={CENTERED}
            onLayout={() => {
              if (index() > 0) return;
              laid = true;
              void pull();
            }}
          >
            {kind() === "user" ? <UserBlock block={block as () => Extract<Row, { type: "user" }>} /> : null}
            {kind() === "text" ? (
              <TextView
                testID={`text:${block().key}`}
                markdown={(block() as Extract<Row, { type: "text" }>).text}
                options={{ streaming: props.online() && props.status() === "running" && block().key === last() }}
                selectable
                styles={TEXT}
              />
            ) : null}
            {kind() === "work" ? (
              <WorkBlock
                work={block as () => Work}
                live={() => live() === block().key}
                open={() => workOpen(block() as Work)}
                fresh={() => takeFresh(block() as Work)}
                onToggle={() => toggleWork(block() as Work)}
                toggles={toggles}
                online={props.online}
                onOpen={props.onOpen}
              />
            ) : null}
          </View>
        );
      }}
    </List>
  );
}
