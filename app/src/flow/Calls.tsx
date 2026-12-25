import { cleanup, computed, createAnimatedValue, effect, platform, reduceMotion, signal, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import type { Tool } from "../protocol/Tool";
import { rowFocus, rowHover } from "../settings/controls";
import { DiffViewer, Icon } from "../ui/kit";
import { duration, NUDGE, nudge, slide, tactile } from "../ui/motion";
import { Shimmer } from "../ui/running";
import { icon, radius, row as rows, space, type } from "../ui/tokens";
import { duration as took, titleIsCommand, toolFacts, toolGlyph, toolTitle, toolView, type Block, type Clip, type ToolFacts, type Took } from "./model";
import { tally, type Call, type Calls, type Now } from "./lines";

export const FADE = 150;
/** Space between a block's own parts. */
export const PART_GAP = platform.desktop ? space(2) : space(3);
export const ROW_HEIGHT = platform.desktop ? rows.text : space(8);
export const said = (d: Took): string => (d.key === "time.seconds" ? t(d.key, d.values) : t(d.key, d.values));
export type BlockOf<K extends Block["type"]> = () => Extract<Block, { type: K }>;

/** Calls remembered by their id and a seq, which stays inside the call's span as updates and older pages widen it. */
class Marked {
  private seqs = new Map<string, number[]>();

  /** The seq the call is remembered by. */
  of({ tool, first, last }: Call): number | undefined {
    return this.seqs.get(tool.id)?.find((n) => n >= first && n <= last);
  }

  add(id: string, seq: number): void {
    this.seqs.set(id, [...(this.seqs.get(id) ?? []), seq]);
  }

  ids = () => this.seqs.keys();

  /** Forgets this call, not another of its id. */
  drop({ tool, first, last }: Call): void {
    const left = (this.seqs.get(tool.id) ?? []).filter((n) => n < first || n > last);
    if (left.length) this.seqs.set(tool.id, left);
    else this.seqs.delete(tool.id);
  }
}

/** Opens and closes tool calls; per-item state lives here, since list cells are reused for other items. */
export class Toggles {
  readonly open = signal<ReadonlySet<string>>(new Set());
  readonly closing = signal<ReadonlySet<string>>(new Set());
  /** Calls the user just opened, so their details fade in rather than show at once when scrolled back. */
  private fresh = new Set<string>();
  /** Moves per tool call: a newer press takes over and an older step that finds a newer count does nothing. */
  private moves = new Map<string, number>();
  /** Counts the lines opened and closed. */
  private readonly turned = signal(0);
  /** The calls of the lines the user opened, and those the user opened by themselves. */
  private readonly lined = new Marked();
  private readonly pins = new Marked();

  keyFor(call: Call): string {
    return `${call.tool.id}@${this.pins.of(call) ?? call.last}`;
  }

  /** The call shows its details. */
  shows = (call: Call): boolean => this.open().has(this.keyFor(call));

  /** What laying out the lines asks about what the user opened. */
  asked(): Pick<Now, "opened" | "keep" | "apart" | "pinned" | "shows" | "state" | "details"> {
    return {
      state: this.turned(),
      details: this.open(),
      opened: (call) => this.lined.of(call) !== undefined,
      keep: (calls) => {
        for (const c of calls) if (this.lined.of(c) === undefined) this.lined.add(c.tool.id, c.last);
      },
      apart: (call) => this.pins.of(call) !== undefined,
      pinned: this.pins.ids,
      shows: this.shows,
    };
  }

  /** Closes calls the user opened, as what holds them closes. */
  shut(calls: readonly Call[]): void {
    const open = new Set(this.open());
    for (const c of calls) {
      open.delete(this.keyFor(c));
      this.pins.drop(c);
    }
    this.open.set(open);
  }

  /** Opens or closes a line of calls; closing it closes the calls in it too, `inner` those their subagents made. */
  toggleLine({ calls, open }: Calls, inner: readonly Call[]): void {
    if (open) {
      for (const c of calls) this.lined.drop(c);
      this.shut([...calls, ...inner]);
    } else this.asked().keep(calls);
    this.turned.set(this.turned() + 1);
  }

  /** Opens a call by itself; its details then stay open as the call grows. */
  pin(call: Call): void {
    this.pins.add(call.tool.id, call.last);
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

export const mono = { fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line } as const;
export const small = { fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight } as const;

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

function Chevron(props: { open: () => boolean }) {
  return (
    <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: props.open() ? "0deg" : "-90deg" }}>
      <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
    </View>
  );
}

/** How many calls failed, those a subagent made too. */
function FailedNote(props: { testID: string; n: number }) {
  return (
    <View testID={props.testID} style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0 }}>
      <Icon glyph="alert" variant="accent" size="small" label={null} />
      <Text class="text-muted-foreground" style={small}>
        {t("flow.calls.failed", { n: props.n })}
      </Text>
    </View>
  );
}

/** Calls in a row as one line: how many of each kind, and how many failed; pressed, they are listed under it. */
export function CallsBlock(props: { line: () => Calls; onToggle: () => void }) {
  const sum = computed(() => tally(props.line().calls));
  const text = () =>
    sum()
      .map(({ kind, n }) => t(`flow.calls.${kind}${props.line().live ? ".running" : ""}.${n === 1 ? "one" : "other"}` as "flow.calls.read.one", { n }))
      .join(" · ");
  const failed = () => (props.line().failed ? t("flow.calls.failed", { n: props.line().failed }) : null);
  return (
    <View
      testID={props.line().key}
      role="button"
      focusable
      accessibilityLabel={failed() ? `${text()} · ${failed()}` : text()}
      accessibilityState={{ expanded: props.line().open }}
      onPress={props.onToggle}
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
        <Chevron open={() => props.line().open} />
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph="grid" variant="muted" size="small" label={null} />
        </View>
      </View>
      <Text class="text-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: platform.desktop ? 1 : 2, fontSize: type.small.size, lineHeight: type.small.line }}>
        {text()}
      </Text>
      {props.line().failed ? <FailedNote testID={`failed:${props.line().key}`} n={props.line().failed} /> : null}
    </View>
  );
}

export function ToolBlock(props: { block: BlockOf<"tool">; toggles: Toggles; live: () => boolean; under: () => boolean; subs: () => readonly Call[]; failed: () => number; onToggle: (change: () => void) => void }) {
  const tool = () => props.block().tool;
  const id = () => tool().id;
  const at = () => props.toggles.keyFor(props.block());
  const open = () => props.toggles.open().has(at()) && !props.toggles.closing().has(at());
  const toggle = () =>
    props.onToggle(() => {
      if (!open()) {
        if (!props.toggles.open().has(at())) props.toggles.pin(props.block());
        props.toggles.opened(at());
      } else {
        props.toggles.set("closing", at(), true);
        props.toggles.shut(props.subs());
      }
    });
  const title = () => toolTitle(tool(), t(`tool.kind.${tool().kind ?? "other"}` as const));
  const status = () => tool().status;
  const facts = computed(() => toolFacts(props.block()));
  const { failed } = props;
  const titleText = () => (
    <Text testID={`tool-title:${id()}`} class="text-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line, ...(titleIsCommand(tool()) ? { fontFamily: token("font-mono") } : null) }}>
      {title()}
    </Text>
  );
  return (
    <View style={{ gap: PART_GAP, paddingLeft: props.under() ? icon.box : 0 }}>
      <View
        testID={`tool:${id()}`}
        role="button"
        focusable
        accessibilityLabel={failed() ? `${title()} · ${t("flow.calls.failed", { n: failed() })}` : title()}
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
          <Chevron open={open} />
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
        {status() === "failed" ? <Icon testID={`failed:${id()}`} glyph="alert" variant="accent" size="small" label={null} /> : failed() ? <FailedNote testID={`failed:${id()}`} n={failed()} /> : null}
      </View>
      <Each of={props.toggles.open().has(at()) ? [at()] : []} key={(k) => k}>
        {(k) => <ToolDetail tool={tool} at={k()} toggles={props.toggles} />}
      </Each>
    </View>
  );
}
