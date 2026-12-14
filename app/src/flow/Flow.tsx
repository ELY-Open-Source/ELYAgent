import { computed, createAnimatedValue, effect, platform, reduceMotion, signal, Text, token, View, windowSize, type ListRef, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import type { Status } from "../protocol/Status";
import type { Tool } from "../protocol/Tool";
import { ActionKey, rowFocus, rowHover } from "../settings/controls";
import { CodeBlock, Icon, List, Spinner, TextView } from "../ui/kit";
import { curve, duration, early, glide, land, promptReveal, tactile } from "../ui/motion";
import { columnPadX, content, dim, icon, row as rows, space, type } from "../ui/tokens";
import { BlockCache, contentText, duration as took, shown, stuckReason, toolGlyph, toolTitle, type Block, type Took } from "./model";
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

/** A tool call's input and output: fades in promptly as the row expands, and fades out over the first 30% before shrinking. */
function ToolDetail(props: { tool: () => Tool; toggles: Toggles; onGone: () => void }) {
  const id = props.tool().id;
  const fresh = props.toggles.takeFresh(id);
  const opacity = createAnimatedValue(fresh ? 0 : 1);
  if (fresh) reduceMotion() ? opacity.timing(1, { duration: FADE }) : promptReveal(opacity, duration("sheet"));
  let fading = false;
  effect(() => {
    if (!props.toggles.closing().has(id)) {
      if (fading) {
        fading = false;
        glide(opacity, 1, reduceMotion() ? FADE : duration("sheet") / 2);
      }
      return;
    }
    if (fading) return;
    fading = true;
    const n = props.toggles.move(id);
    (reduceMotion() ? opacity.timing(0, { duration: FADE }) : early(opacity, duration("sheet"))).then(() => {
      if (!props.toggles.current(id, n)) return;
      props.onGone();
      props.toggles.set("closing", id, false);
      props.toggles.set("open", id, false);
    });
  });
  const output = () => {
    const tool = props.tool();
    return tool.output ?? (tool.content?.length ? contentText(tool.content) : null);
  };
  return (
    <View style={{ gap: PART_GAP, paddingLeft: icon.box + space(2), opacity }}>
      {props.tool().input != null ? <CodeBlock testID={`input:${id}`} variant="panel" title={t("flow.tool.input")} code={shown(props.tool().input)} /> : null}
      {output() != null ? <CodeBlock testID={`output:${id}`} variant="panel" title={t("flow.tool.output")} code={shown(output())} /> : null}
    </View>
  );
}

function ToolBlock(props: { block: BlockOf<"tool">; toggles: Toggles; online: () => boolean }) {
  let row: ViewRef | undefined;
  const tool = () => props.block().tool;
  const id = () => tool().id;
  const open = () => props.toggles.open().has(id()) && !props.toggles.closing().has(id());
  const turn = createAnimatedValue(open() ? 1 : 0);
  let shownId = id();
  effect(() => {
    if (id() === shownId) return;
    shownId = id();
    turn.set(open() ? 1 : 0);
  });
  const grow = () => {
    if (!reduceMotion()) row?.animateLayout(curve(duration("sheet")));
  };
  const toggle = () => {
    const opening = !open();
    if (reduceMotion()) turn.set(opening ? 1 : 0);
    else land(turn, opening ? 1 : 0);
    if (opening) {
      grow();
      props.toggles.opened(id());
    } else {
      props.toggles.set("closing", id(), true);
    }
  };
  const title = () => toolTitle(tool(), t(`tool.kind.${tool().kind ?? "other"}` as const));
  const status = () => tool().status;
  return (
    <View ref={(r) => (row = r)} style={{ gap: PART_GAP }}>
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
          <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }] }}>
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
        <Text testID={`tool-title:${id()}`} class="text-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
          {title()}
        </Text>
        {props.online() && (status() === "pending" || status() === "in_progress") ? <Spinner label={title()} variant="dots" size="small" /> : null}
        {status() === "failed" ? <Icon testID={`failed:${id()}`} glyph="alert" variant="accent" size="small" label={null} /> : null}
      </View>
      {props.toggles.open().has(id()) ? <ToolDetail tool={tool} toggles={props.toggles} onGone={grow} /> : null}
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

function StuckFooter(props: { events: () => readonly ThreadEvent[]; canContinue: () => boolean; onContinue: () => void }) {
  const opacity = createAnimatedValue(0);
  reduceMotion() ? opacity.timing(1, { duration: FADE }) : promptReveal(opacity, duration("sheet"));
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

/** The selected thread's events as 4 kinds of blocks in a virtual list that opens at the end, reads older pages near the top, and ends with the stuck reason and Continue. */
export function Flow(props: FlowProps) {
  const toggles = new Toggles();
  const cache = new BlockCache();
  const items = computed(() => cache.update(props.events()));
  const last = computed(() => items()[items().length - 1]?.key);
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
  const keep = async (head: Extract<Block, { type: "text" }>, offset: number, h0: number) => {
    const k = items().findIndex((b) => b.type === "text" && b.from < head.from && b.to >= head.from);
    if (k < 0) return;
    await list?.measureScrollPosition();
    const h1 = await height(items()[k].key);
    if (h1 === null) return console.warn(`flow: no cell for joined row ${items()[k].key}; position not kept`);
    list?.scrollToIndex({ index: k, viewOffset: -(offset + h1 - h0), animated: false });
  };
  /** Reads a page when the list approaches its start, then more while the viewport stays in reach of the top; asked again when the first row is laid out and on reconnecting. */
  const pull = async (approached = false) => {
    if (!laid || !props.online() || reading) return;
    reading = true;
    try {
      for (let read = approached; props.online() && props.more() && (read || (await near())); read = false) {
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
            {kind() === "user" ? <UserBlock block={block as BlockOf<"user">} /> : null}
            {kind() === "text" ? (
              <TextView
                testID={`text:${block().key}`}
                markdown={(block() as Extract<Block, { type: "text" }>).text}
                options={{ streaming: props.online() && props.status() === "running" && block().key === last() }}
                selectable
                styles={TEXT}
              />
            ) : null}
            {kind() === "tool" ? <ToolBlock block={block as BlockOf<"tool">} toggles={toggles} online={props.online} /> : null}
            {kind() === "consult" ? <ConsultBlock block={block as BlockOf<"consult">} online={props.online} onOpen={props.onOpen} /> : null}
          </View>
        );
      }}
    </List>
  );
}
