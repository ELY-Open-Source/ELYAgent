import { cleanup, computed, createAnimatedValue, effect, keymap, platform, reduceMotion, Scroll, signal, Text, token, untracked, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import { Panel } from "../flow/Flow";
import { clip, contentText, shown, toolGlyph, toolTitle, type Clip } from "../flow/model";
import { failureText } from "../panel/files";
import type { Permit } from "../protocol/Permit";
import type { Question } from "../protocol/Question";
import type { QuestionAnswer } from "../protocol/QuestionAnswer";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { ActionKey, hairline, IconKey } from "../settings/controls";
import { Icon } from "../ui/kit";
import { escapeLayer, modalOpen } from "../ui/escape";
import { duration, fade, nudge, slide } from "../ui/motion";
import { chatColumn } from "../ui/chatWidth";
import { answerGate, type Hand, type Writing } from "./gate";
import { caret } from "./Keys";
import { OptionRow } from "./OptionRow";
import { answersOf, choices, complete, filled, Questions, toggle, type Form } from "./Questions";
import { icon, radius, row, space, type } from "../ui/tokens";

/** A pending request: its tool and options once its event is read, null while the thread page holding it is still loading. */
export type Ask = { id: string; request: { tool: Tool | null; options: readonly Permit[]; questions?: readonly Question[] } | null };

/** The pending ids in Core's order, each with its request event when the loaded thread holds it. */
export function asksFrom(ids: readonly string[], events: readonly ThreadEvent[]): Ask[] {
  const found = new Map<string, Ask["request"]>();
  for (const e of events) if (e.type === "permission" && !e.outcome) found.set(e.id, { tool: e.tool ?? null, options: e.options ?? [], ...(e.questions?.length ? { questions: e.questions } : {}) });
  return ids.map((id) => ({ id, request: found.get(id) ?? null }));
}

/** The input exactly as the agent sent it, a string as it is and anything else as JSON, clipped like a tool's input. */
export function askDetail(tool: Tool): Clip | null {
  return tool.input != null ? clip(shown(tool.input), "head") : null;
}

/** The edits the agent says the call makes, each its path, then the lines it takes out and puts in; null when it says none. */
export function askDiff(tool: Tool): Clip | null {
  const diffs = (tool.content ?? []).filter((block) => (block as { type?: string }).type === "diff");
  return diffs.length ? clip(contentText(diffs), "head") : null;
}

/** The request's name: a multi-line title (an agent's question) in full, else the one-line tool title, else `fallback`. */
export function askTitle(tool: Tool, fallback: string): string {
  const title = tool.title?.trim() ?? "";
  return /[\r\n]/.test(title) ? title : toolTitle(tool, fallback);
}

/** How the answer to one request stands: on its way, and the failure of the last one. */
type Answered = { pending: boolean; failure: string | null };

/** Answers by key, held by the card's owner so one on its way and its failure outlive the card when the user moves to another session and back. */
export function answers() {
  const state = signal<ReadonlyMap<string, Answered>>(new Map());
  const set = (key: string, next: Answered) => {
    const map = new Map(state());
    if (!next.pending && next.failure === null) map.delete(key);
    else map.set(key, next);
    state.set(map);
  };
  const forms = signal<ReadonlyMap<string, Form>>(new Map());
  const fill = (key: string, form: Form | null) => {
    const map = new Map(forms());
    if (form === null) map.delete(key);
    else map.set(key, form);
    forms.set(map);
  };
  return {
    /** What the user has filled in of a form, kept while they look at another session; it goes once an answer is taken. */
    form: (key: string): Form => forms().get(key) ?? {},
    fill,
    of: (key: string): Answered => state().get(key) ?? { pending: false, failure: null },
    /** Sends one answer per key at a time: clears its failure, then records how it ends. */
    track: (key: string, answer: () => Promise<unknown>) => {
      if (untracked(() => state().get(key)?.pending)) return Promise.reject(new Error(`an answer to ${key} is already on its way`));
      set(key, { pending: true, failure: null });
      return answer().then(
        () => {
          set(key, { pending: false, failure: null });
          fill(key, null);
        },
        (e) => {
          set(key, { pending: false, failure: failureText(e) });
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
  /** It stands in for the input card, so it carries Stop and the counts itself. */
  alone?: () => boolean;
  /** What the user is writing beside the request. */
  writing?: Writing;
  /** Another page stands over the session: nothing here takes a key or the focus. */
  covered?: () => boolean;
  /** The counts of what the approval covers (queued messages, attachments), shown in its key row. */
  badges?: () => JSX.Element | null;
  online: () => boolean;
  running: () => boolean;
  onChoose: (id: string, option: string, answers?: QuestionAnswer[]) => Promise<unknown>;
  /** What the user has filled in of request `id`'s form, as the owner keeps it. */
  form?: (id: string) => Form;
  onForm?: (id: string, form: Form) => void;
  onStop: () => Promise<unknown>;
  /** Why the last stop of this turn failed. */
  stopError?: () => string | null;
};

const INSET = platform.desktop ? space(3) : space(4);

/** What the agent waits on the user for, above the input card: one request at a time, what it would do, then its options as the agent wrote them, numbered for the keys that pick them. */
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
  const choose = async (id: string, option: string, by: Hand = "keys", given?: QuestionAnswer[]) => {
    if (!gate.allows(by)) return;
    busy.set(true);
    try {
      await props.onChoose(id, option, given);
    } catch (e) {
      console.error(`approval: choosing ${option} for ${id} failed: ${e}`);
    } finally {
      busy.set(false);
    }
  };
  const stop = (by: Hand) => {
    if (!gate.allows(by)) return;
    busy.set(true);
    props
      .onStop()
      .catch((e) => console.error(`approval: stop failed: ${e}`))
      .finally(() => busy.set(false));
  };
  const stopFailure = () => props.stopError?.() ?? null;
  const options = () => current()?.request?.options ?? [];
  const questions = () => current()?.request?.questions ?? [];
  const form = () => props.form?.(current()?.id ?? "") ?? {};
  const onForm = (next: Form) => {
    gate.forget();
    props.onForm?.(untracked(current)!.id, next);
  };
  const words = caret();
  /** The question of a form that shows. */
  const page = signal(0);
  const shownAt = computed(() => Math.min(page(), Math.max(questions().length - 1, 0)));
  /** Marks an option, null being the user's own words; the one option of a question that takes one goes on to the next question. */
  const mark = (q: Question, value: string | null) => {
    onForm(toggle(untracked(form), q, value));
    if (q.kind === "single" && value !== null) turn(1);
    if (value === null && filled(untracked(form), q.id).own) words.focus();
  };
  const turn = (by: number) => page.set(Math.min(Math.max(untracked(shownAt) + by, 0), untracked(questions).length - 1));
  const ready = () => !off() && complete(questions(), form());
  const submit = (by: Hand) => {
    if (untracked(ready)) void choose(untracked(current)!.id, "accept", by, untracked(() => answersOf(questions(), form())));
  };
  /** The option the keys act on: the agent's allow-once option when a request opens, then where the arrows or the focus move it. */
  const sel = signal<string | null>(null);
  const opened = computed(() => (current()?.request ? current()!.id : null));
  effect(() => {
    opened();
    page.set(0);
    const list = untracked(options);
    sel.set(list.find((o) => o.kind === "allow_once")?.id ?? list[0]?.id ?? null);
  });
  /** The keys answer on a desktop while no dialog is over the app; a phone answers by touch, and its back button must not reject. */
  const keyed = () => platform.desktop && !modalOpen() && !props.covered?.();
  /** The words of the user's own in the answers. */
  const own = computed(() => questions().some((q) => (q.kind === "text" || filled(form(), q.id).own) && filled(form(), q.id).text !== ""));
  const gate = answerGate({
    shown: () => {
      const ask = current();
      return ask && `${ask.id}\n${ask.request !== null}`;
    },
    closed: () => busy() || !props.online() || Boolean(props.covered?.()) || modalOpen() || (current() !== null && props.answered(current()!.id).pending),
    writing: props.writing,
    own,
  });
  const move = (by: number) => {
    if (untracked(off)) return;
    const list = untracked(options);
    const i = list.findIndex((o) => o.id === untracked(sel));
    if (list.length) sel.set(list[Math.min(Math.max(i + by, 0), list.length - 1)].id);
  };
  /** 1 to 9 pick that option: at once for an approval; in a form they mark it, and Submit sends it. */
  const digits = () => {
    const q = questions()[shownAt()];
    const picks = q ? choices(q).map((value) => () => mark(q, value)) : options().map((o) => () => void choose(untracked(current)!.id, o.id));
    return Object.fromEntries(picks.slice(0, 9).map((pick, i) => [String(i + 1), () => !untracked(off) && pick()]));
  };
  const confirm = () => {
    const ask = untracked(current);
    const id = untracked(sel);
    if (ask && id !== null && !untracked(off)) void choose(ask.id, id);
  };
  effect(() => {
    if (!keyed() || !current()?.request) return;
    const arrow = (go: () => void) => () => (untracked(gate.writing) ? gate.turn() : go());
    const asksForm = questions().length > 0;
    const arrows = asksForm ? { left: () => turn(-1), right: () => turn(1) } : { up: () => move(-1), left: () => move(-1), down: () => move(1), right: () => move(1) };
    keymap.bind({ up: gate.turn, down: gate.turn, ...Object.fromEntries(Object.entries(arrows).map(([key, go]) => [key, arrow(go)])), ...(asksForm ? null : { enter: confirm }), ...digits() }, { when: "notEditing" });
  });
  effect(() => {
    const reject = options().find((o) => o.kind === "reject_once") ?? options().find((o) => o.kind === "reject_always");
    const ask = current();
    if (keyed() && reject && ask) escapeLayer({ text: false, close: () => (untracked(gate.writing) ? gate.turn() : void choose(ask.id, reject.id)) });
  });
  const reveal = createAnimatedValue(0);
  void (reduceMotion() ? fade(reveal, 1) : slide(reveal, 1, duration("sheet")));
  /** Nothing here can be pressed: a request just shown is drawn so too, as no answer counts yet. */
  const off = () => !gate.stands();
  const compact = () => props.compact?.() ?? false;
  const alone = () => compact() || (props.alone?.() ?? true);
  const title = () => (
    <Text class="text-accent" style={{ flex: 1, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
      {t("approval.title")}
    </Text>
  );
  /** The error scrolls with the request, so the options keep their place. */
  const failure = () => (
    <>
      {error() !== null ? (
        <Text testID="approval-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {`${t("approval.failed")}\n${error()}`}
        </Text>
      ) : null}
      {alone() && stopFailure() !== null ? (
        <Text testID="approval-stop-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t("composer.error.stop_failed", { reason: stopFailure()! })}
        </Text>
      ) : null}
    </>
  );
  const keys = () => (
    <>
      {alone() ? props.badges?.() : null}
      {props.asks().length > 1 ? (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <IconKey testID="approval-prev" glyph="chevronUp" label={t("approval.prev")} onPress={() => step(-1)} />
          <Text testID="approval-position" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontVariant: ["tabular-nums"] }}>
            {t("approval.position", { index: at() + 1, total: props.asks().length })}
          </Text>
          <IconKey testID="approval-next" glyph="chevronDown" label={t("approval.next")} onPress={() => step(1)} />
        </View>
      ) : null}
      {alone() && props.running() ? <Pressed gate={gate}><ActionKey onPressDown={gate.down("stop")} onPressUp={gate.up} testID="approval-stop" label={t("approval.stop")} variant="danger" disabled={off()} onPress={(e) => stop(gate.hand("stop", e))} /></Pressed> : null}
    </>
  );
  return (
    <View
      testID="approval"
      role="alert"
      class="bg-card"
      onFocusIn={gate.turn}
      onPressDown={gate.turn}
      style={{
        ...chatColumn(),
        borderWidth: 1,
        borderColor: hairline(),
        borderRadius: radius.panel,
        padding: compact() ? space(2) : INSET,
        maxHeight: props.room(),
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
        const [diff, detail] = request.tool ? [askDiff(request.tool), askDetail(request.tool)] : [null, null];
        const asked = request.questions ?? [];
        const intro = request.tool ? askTitle(request.tool, "") : "";
        if (asked.length)
          return (
            <>
              <Scroll testID="approval-body" style={{ flexShrink: 1, minHeight: compact() ? 0 : row.control }} contentStyle={{ gap: space(3) }}>
                {compact() ? title() : null}
                {intro && !(asked.length === 1 && asked[0].text === intro) ? (
                  <Text testID="approval-tool" class="text-card-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
                    {intro}
                  </Text>
                ) : null}
                <Questions questions={asked} at={shownAt} onAt={page.set} form={form} off={off} onForm={(next) => (props.writing?.edited(), onForm(next))} onMark={mark} ownRef={words.ref} />
                {failure()}
              </Scroll>
              <View testID="approval-keys" style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                <Pressed gate={gate}><ActionKey onPressDown={gate.down("submit")} onPressUp={gate.up} testID="question-submit" label={t("composer.question.submit")} disabled={!ready()} insideCard onPress={(e) => submit(gate.hand("submit", e))} /></Pressed>
                <Pressed gate={gate}><ActionKey onPressDown={gate.down("skip")} onPressUp={gate.up} testID="question-skip" label={t("composer.question.skip")} disabled={off()} insideCard onPress={(e) => void choose(ask.id, "decline", gate.hand("skip", e))} /></Pressed>
                <View style={{ flex: 1 }} />
                {compact() ? keys() : null}
              </View>
            </>
          );
        const options = () => (
          <Each of={request.options} key={(o) => o.id}>
            {(option, index) => (
              <OptionRow
                testID={`approval-option:${option().id}`}
                role="button"
                label={optionLabel(option())}
                words={request.tool?.kind === "execute" ? commandWords(option()) : undefined}
                number={!compact() && index() < 9 ? index() + 1 : null}
                aim={keyed() && gate.keys() && sel() === option().id}
                off={off()}
                onFocus={() => (gate.focused(), sel.set(option().id))}
                onPressDown={gate.down(option().id)}
                onPressUp={gate.up}
                onPress={(e) => void choose(ask.id, option().id, gate.hand(option().id, e))}
              />
            )}
          </Each>
        );
        return (
          <>
            <Scroll testID="approval-body" style={{ flexShrink: 1, minHeight: compact() ? 0 : row.control }} contentStyle={{ gap: space(2) }}>
              {compact() ? title() : null}
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
                  <Icon glyph={toolGlyph(request.tool?.kind)} size="small" variant="muted" label={null} />
                </View>
                <Text testID="approval-tool" class="text-card-foreground" style={{ flex: 1, minWidth: 0, fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
                  {request.tool ? askTitle(request.tool, t("approval.tool")) : t("approval.tool")}
                </Text>
              </View>
              {diff ? <Panel testID="approval-diff" clip={diff} /> : null}
              {detail ? <Panel testID="approval-detail" clip={detail} /> : null}
              {failure()}
            </Scroll>
            {compact() ? (
              <View testID="approval-keys" style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                <Scroll horizontal scrollbar={false} style={{ flex: 1, minWidth: 0 }} contentStyle={{ flexDirection: "row", gap: space(2) }}>
                  {options()}
                </Scroll>
                {keys()}
              </View>
            ) : (
              <Scroll testID="approval-options" style={{ flexShrink: 0, maxHeight: Math.max(row.control * 2, props.room() * 0.6) }} contentStyle={{ gap: space(0.5) }}>
                {options()}
              </Scroll>
            )}
          </>
        );
      })()}
      {current()?.request ? null : failure()}
    </View>
  );
}

/** The option Ely adds says what it covers: programs, a host, or without a list the session's folder; the agent's own keep their names. */
const optionLabel = (o: Permit) => (o.scope !== "session" ? o.name : o.covers?.length ? t("composer.permit.session.covers", { what: o.covers.join(", ") }) : t("composer.permit.session.files"));

/** The same words with the programs in the code font. */
function commandWords(o: Permit): JSX.Element | undefined {
  if (o.scope !== "session" || !o.covers?.length) return undefined;
  const [before, after] = t("composer.permit.session.covers", { what: "\n" }).split("\n");
  return [before, ...o.covers.flatMap((c, i) => [i ? ", " : "", <Text style={{ fontFamily: token("font-mono") }}>{c}</Text>]), after];
}

/** One of the card's keys: the focus coming to it turns the user to the request, from an answer being written too. */
function Pressed(props: { gate: ReturnType<typeof answerGate>; children?: JSX.Element }) {
  return (
    <View onFocusIn={props.gate.focused}>
      {props.children}
    </View>
  );
}
