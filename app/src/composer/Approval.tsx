import { computed, createAnimatedValue, platform, reduceMotion, Scroll, signal, Text, token, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import { Panel } from "../flow/Flow";
import { clip, shown, toolGlyph, toolTitle, type Clip } from "../flow/model";
import { Failed } from "../net/core";
import type { Permit } from "../protocol/Permit";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { ActionKey, hairline, IconKey, rowHover } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, fade, nudge, press, slide, tactile } from "../ui/motion";
import { content, icon, radius, row, space, type } from "../ui/tokens";

/** A pending request: its tool and options once its event is read, null while the thread page holding it is still loading. */
export type Ask = { id: string; request: { tool: Tool | null; options: readonly Permit[] } | null };

/** The pending ids in Core's order, each with its request event when the loaded thread holds it. */
export function asksFrom(ids: readonly string[], events: readonly ThreadEvent[]): Ask[] {
  const found = new Map<string, Ask["request"]>();
  for (const e of events) if (e.type === "permission" && !e.outcome) found.set(e.id, { tool: e.tool ?? null, options: e.options ?? [] });
  return ids.map((id) => ({ id, request: found.get(id) ?? null }));
}

/** The input exactly as the agent sent it, a string as it is and anything else as JSON, clipped like a tool's input. */
export function askDetail(tool: Tool): Clip | null {
  return tool.input != null ? clip(shown(tool.input), "head") : null;
}

/** The request's name: a multi-line title (an agent's question) in full, else the one-line tool title, else `fallback`. */
export function askTitle(tool: Tool, fallback: string): string {
  const title = tool.title?.trim() ?? "";
  return /[\r\n]/.test(title) ? title : toolTitle(tool, fallback);
}

export type ApprovalProps = {
  asks: () => readonly Ask[];
  /** The height, in points, the request may take before it scrolls; on a compact height, the whole card's. */
  room: () => number;
  /** A compact height: the options sit in one fixed key row with the counts and Stop, and only the request scrolls. */
  compact?: () => boolean;
  /** The counts of what the approval covers (queued messages, attachments), shown in its key row. */
  badges?: () => JSX.Element | null;
  online: () => boolean;
  running: () => boolean;
  onChoose: (id: string, option: string) => Promise<unknown>;
  onStop: () => Promise<unknown>;
};

const INSET = platform.desktop ? space(3) : space(4);

/** The card that takes the input card's place while the agent waits on the user: one request at a time, its options as the agent wrote them. */
export function Approval(props: ApprovalProps) {
  const picked = signal<string | null>(null);
  const busy = signal(false);
  const failed = signal<ReadonlyMap<string, string>>(new Map());
  let last = 0;
  const at = computed(() => {
    const list = props.asks();
    const i = list.findIndex((a) => a.id === picked());
    last = i >= 0 ? i : Math.min(last, Math.max(list.length - 1, 0));
    return last;
  });
  const current = () => props.asks()[at()] ?? null;
  const error = () => failed().get(current()?.id ?? "") ?? null;
  const fail = (id: string, message: string | null) => {
    const next = new Map(failed());
    if (message === null) next.delete(id);
    else next.set(id, message);
    failed.set(next);
  };
  const step = (by: number) => {
    const list = props.asks();
    picked.set(list[(at() + by + list.length) % list.length]?.id ?? null);
  };
  const choose = async (id: string, option: string) => {
    busy.set(true);
    fail(id, null);
    try {
      await props.onChoose(id, option);
    } catch (e) {
      console.error(`approval: choosing ${option} for ${id} failed: ${e}`);
      fail(id, e instanceof Failed ? e.failure.message : String(e));
    } finally {
      busy.set(false);
    }
  };
  const stop = () => {
    busy.set(true);
    props
      .onStop()
      .catch((e) => console.error(`approval: stop failed: ${e}`))
      .finally(() => busy.set(false));
  };
  const reveal = createAnimatedValue(0);
  void (reduceMotion() ? fade(reveal, 1) : slide(reveal, 1, duration("sheet")));
  const off = () => busy() || !props.online();
  const compact = () => props.compact?.() ?? false;
  const title = () => (
    <Text class="text-accent" style={{ flex: 1, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
      {t("approval.title")}
    </Text>
  );
  const keys = () => (
    <>
      {props.badges?.()}
      {props.asks().length > 1 ? (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <IconKey testID="approval-prev" glyph="chevronUp" label={t("approval.prev")} onPress={() => step(-1)} />
          <Text testID="approval-position" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"] }}>
            {t("approval.position", { index: at() + 1, total: props.asks().length })}
          </Text>
          <IconKey testID="approval-next" glyph="chevronDown" label={t("approval.next")} onPress={() => step(1)} />
        </View>
      ) : null}
      {props.running() ? <ActionKey testID="approval-stop" label={t("approval.stop")} variant="danger" disabled={off()} onPress={stop} /> : null}
    </>
  );
  return (
    <View
      testID="approval"
      role="alert"
      class="bg-card"
      style={{
        width: "100%",
        maxWidth: content,
        borderWidth: 1,
        borderColor: hairline(),
        borderRadius: radius.panel,
        padding: compact() ? space(2) : INSET,
        maxHeight: compact() ? props.room() : undefined,
        gap: space(2),
        opacity: reveal,
        translate: reduceMotion() ? undefined : [0, nudge(reveal)],
      }}
    >
      {compact() ? null : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          {title()}
          {keys()}
        </View>
      )}
      {(() => {
        const ask = current();
        if (!ask) return compact() ? <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>{title()}{keys()}</View> : null;
        const request = ask.request;
        if (!request) {
          const loading = (
            <Text testID="approval-loading" class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
              {t("approval.loading")}
            </Text>
          );
          return compact() ? (
            <>
              {loading}
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>{title()}{keys()}</View>
            </>
          ) : (
            loading
          );
        }
        const detail = request.tool ? askDetail(request.tool) : null;
        const options = () => (
          <Each of={request.options} key={(o) => o.id}>
            {(option) => <Choice permit={option} off={off} onPress={() => void choose(ask.id, option().id)} />}
          </Each>
        );
        return (
          <>
            <Scroll testID="approval-body" style={compact() ? { flexShrink: 1, minHeight: 0 } : { flexShrink: 1, maxHeight: Math.max(row.control * 2, props.room()) }} contentStyle={{ gap: space(2) }}>
              {compact() ? title() : null}
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
                  <Icon glyph={toolGlyph(request.tool?.kind)} size="small" variant="muted" label={null} />
                </View>
                <Text testID="approval-tool" class="text-card-foreground" style={{ flex: 1, minWidth: 0, fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
                  {request.tool ? askTitle(request.tool, t("approval.tool")) : t("approval.tool")}
                </Text>
              </View>
              {detail ? <Panel testID="approval-detail" clip={detail} /> : null}
              {compact() ? null : options()}
            </Scroll>
            {compact() ? (
              <View testID="approval-keys" style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                <Scroll horizontal scrollbar={false} style={{ flex: 1, minWidth: 0 }} contentStyle={{ flexDirection: "row", gap: space(2) }}>
                  {options()}
                </Scroll>
                {keys()}
              </View>
            ) : null}
          </>
        );
      })()}
      {error() !== null ? (
        <Text testID="approval-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {`${t("approval.failed")}\n${error()}`}
        </Text>
      ) : null}
    </View>
  );
}

/** One of the agent's options as a full-width key whose text wraps, so options that differ only at the end read in full. */
function Choice(props: { permit: () => Permit; off: () => boolean; onPress: () => void }) {
  const primary = () => props.permit().kind === "allow_once";
  const over = signal(false);
  const lit = () => over() && !props.off();
  return (
    <View
      testID={`approval-option:${props.permit().id}`}
      role="button"
      accessibilityLabel={props.permit().name}
      accessibilityState={{ disabled: props.off() }}
      disabled={props.off()}
      focusable={!props.off()}
      onPress={() => {
        if (!props.off()) props.onPress();
      }}
      onMouseEnter={() => over.set(true)}
      onMouseLeave={() => over.set(false)}
      activeStyle={props.off() ? undefined : press()}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: 2 }}
      style={{
        minHeight: row.control,
        justifyContent: "center",
        paddingHorizontal: space(3),
        paddingVertical: space(1.5),
        borderRadius: radius.control,
        backgroundColor: primary() ? token(lit() ? "foreground" : "accent") : lit() ? rowHover() : token("background"),
        borderWidth: primary() ? 0 : 1,
        borderColor: hairline(),
        opacity: props.off() ? 0.6 : 1,
        ...tactile("background-color, opacity, transform"),
      }}
    >
      <Text class={primary() ? (lit() ? "text-background" : "text-accent-foreground") : "text-foreground"} style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
        {props.permit().name}
      </Text>
    </View>
  );
}
