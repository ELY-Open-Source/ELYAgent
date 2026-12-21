import { computed, createAnimatedValue, effect, keymap, platform, reduceMotion, Scroll, signal, Text, token, untracked, View, type JSX, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Panel } from "../flow/Flow";
import { clip, shown, toolGlyph, toolTitle, type Clip } from "../flow/model";
import { Failed } from "../net/core";
import type { Permit } from "../protocol/Permit";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { ActionKey, hairline, IconKey, rowHover } from "../settings/controls";
import { Icon } from "../ui/kit";
import { escapeLayer, modalOpen } from "../ui/escape";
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

/** How the answer to one request stands: on its way, and the failure of the last one. */
export type Answered = { pending: boolean; failure: string | null };

/** Answers by key, held by the card's owner so one on its way and its failure outlive the card when the user moves to another session and back. */
export function answers() {
  const state = signal<ReadonlyMap<string, Answered>>(new Map());
  const set = (key: string, next: Answered) => {
    const map = new Map(state());
    if (!next.pending && next.failure === null) map.delete(key);
    else map.set(key, next);
    state.set(map);
  };
  return {
    of: (key: string): Answered => state().get(key) ?? { pending: false, failure: null },
    /** Sends one answer per key at a time: clears its failure, then records how it ends. */
    track: (key: string, answer: () => Promise<unknown>) => {
      if (untracked(() => state().get(key)?.pending)) return Promise.reject(new Error(`an answer to ${key} is already on its way`));
      set(key, { pending: true, failure: null });
      return answer().then(
        () => set(key, { pending: false, failure: null }),
        (e) => {
          set(key, { pending: false, failure: e instanceof Failed ? e.failure.message : String(e) });
          throw e;
        },
      );
    },
  };
}

export type ApprovalProps = {
  asks: () => readonly Ask[];
  /** The answer to request `id` as the owner keeps it. */
  answered: (id: string) => Answered;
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
  /** Why the last stop of this turn failed. */
  stopError?: () => string | null;
};

const INSET = platform.desktop ? space(3) : space(4);

/** The card that takes the input card's place while the agent waits on the user: one request at a time, its options as the agent wrote them. */
export function Approval(props: ApprovalProps) {
  const picked = signal<string | null>(null);
  const busy = signal(false);
  let last = 0;
  const at = computed(() => {
    const list = props.asks();
    const i = list.findIndex((a) => a.id === picked());
    last = i >= 0 ? i : Math.min(last, Math.max(list.length - 1, 0));
    return last;
  });
  const current = () => props.asks()[at()] ?? null;
  const error = () => {
    const id = current()?.id;
    return id === undefined ? null : props.answered(id).failure;
  };
  const step = (by: number) => {
    const list = props.asks();
    picked.set(list[(at() + by + list.length) % list.length]?.id ?? null);
  };
  const choose = async (id: string, option: string) => {
    busy.set(true);
    try {
      await props.onChoose(id, option);
    } catch (e) {
      console.error(`approval: choosing ${option} for ${id} failed: ${e}`);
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
  const stopFailure = () => props.stopError?.() ?? null;
  const options = () => current()?.request?.options ?? [];
  /** The option the keys act on: the agent's allow-once option when a request opens, then where the arrows or the focus move it. */
  const sel = signal<string | null>(null);
  const opened = computed(() => (current()?.request ? current()!.id : null));
  effect(() => {
    opened();
    const list = untracked(options);
    sel.set(list.find((o) => o.kind === "allow_once")?.id ?? list[0]?.id ?? null);
  });
  /** The keys answer on a desktop while no dialog is over the app; a phone answers by touch, and its back button must not reject. */
  const keyed = () => platform.desktop && !modalOpen();
  const move = (by: number) => {
    if (untracked(off)) return;
    const list = untracked(options);
    const i = list.findIndex((o) => o.id === untracked(sel));
    if (list.length) sel.set(list[Math.min(Math.max(i + by, 0), list.length - 1)].id);
  };
  const confirm = () => {
    const ask = untracked(current);
    const id = untracked(sel);
    if (ask && id !== null && !untracked(off)) void choose(ask.id, id);
  };
  effect(() => {
    if (keyed() && current()?.request) keymap.bind({ up: () => move(-1), left: () => move(-1), down: () => move(1), right: () => move(1), enter: confirm }, { when: "notEditing" });
  });
  effect(() => {
    const reject = options().find((o) => o.kind === "reject_once") ?? options().find((o) => o.kind === "reject_always");
    const ask = current();
    if (keyed() && reject && ask) escapeLayer({ text: false, close: () => !untracked(off) && void choose(ask.id, reject.id) });
  });
  const reveal = createAnimatedValue(0);
  void (reduceMotion() ? fade(reveal, 1) : slide(reveal, 1, duration("sheet")));
  const off = () => busy() || !props.online() || (current() !== null && props.answered(current()!.id).pending);
  const compact = () => props.compact?.() ?? false;
  const title = () => (
    <Text class="text-accent" style={{ flex: 1, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
      {t("approval.title")}
    </Text>
  );
  /** On a compact height the error scrolls with the request, so the keys row keeps its place. */
  const failure = () => (
    <>
      {error() !== null ? (
        <Text testID="approval-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {`${t("approval.failed")}\n${error()}`}
        </Text>
      ) : null}
      {stopFailure() !== null ? (
        <Text testID="approval-stop-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t("composer.error.stop_failed", { reason: stopFailure()! })}
        </Text>
      ) : null}
    </>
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
            {(option) => <Choice permit={option} primary={() => option().id === request.options.find((o) => o.kind === "allow_once")?.id} off={off} aim={() => keyed() && !off() && sel() === option().id} onFocus={() => sel.set(option().id)} onPress={() => void choose(ask.id, option().id)} />}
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
              {compact() ? failure() : null}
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
      {compact() && current()?.request ? null : failure()}
    </View>
  );
}

/** One of the agent's options as a full-width key whose text wraps, so options that differ only at the end read in full. */
/** `primary`: the one accent key, the first that allows once; `aim`: the keys' selection, given the focus whenever it becomes so. */
function Choice(props: { permit: () => Permit; primary: () => boolean; off: () => boolean; aim: () => boolean; onFocus: () => void; onPress: () => void }) {
  const primary = () => props.primary() && !props.off();
  const over = signal(false);
  let ref: ViewRef | undefined;
  effect(() => {
    if (props.aim()) queueMicrotask(() => ref?.focus());
  });
  const lit = () => over() && !props.off();
  return (
    <View
      ref={(r) => (ref = r)}
      testID={`approval-option:${props.permit().id}`}
      role="button"
      accessibilityLabel={props.permit().name}
      accessibilityState={{ disabled: props.off() }}
      disabled={props.off()}
      focusable={!props.off()}
      onFocus={props.onFocus}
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
        backgroundColor: primary() ? token(lit() ? "foreground" : "accent") : lit() ? rowHover() : "transparent",
        ...tactile("background-color, transform"),
      }}
    >
      <Text class={props.off() ? "text-muted-foreground" : primary() ? (lit() ? "text-background" : "text-accent-foreground") : "text-foreground"} style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
        {props.permit().name}
      </Text>
    </View>
  );
}
