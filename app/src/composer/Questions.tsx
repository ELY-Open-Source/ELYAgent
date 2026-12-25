import { computed, platform, Text, token, View, type InputRef } from "nsh";
import { t } from "nsh/i18n";
import type { Question } from "../protocol/Question";
import type { QuestionAnswer } from "../protocol/QuestionAnswer";
import { hairline } from "../settings/controls";
import { Icon, Input } from "../ui/kit";
import { press, tactile } from "../ui/motion";
import { icon, lines, radius, row, space, type } from "../ui/tokens";
import { OptionRow } from "./OptionRow";

/** What the user has filled in for one question: the options picked, and words of their own, which count while `own` is on. */
export type Filled = { picked: readonly string[]; own: boolean; text: string };
/** A form being filled in, by question id. */
export type Form = Readonly<Record<string, Filled>>;
const EMPTY: Filled = { picked: [], own: false, text: "" };
export const filled = (form: Form, id: string): Filled => (Object.hasOwn(form, id) ? form[id] : EMPTY);

/** The form with one press on option `value`, null being the user's own words: a single choice moves, one of several goes on or off. */
export function toggle(form: Form, q: Question, value: string | null): Form {
  const was = filled(form, q.id);
  const many = q.kind === "multi";
  const next: Filled =
    value === null
      ? { ...was, own: many ? !was.own : true, picked: many ? was.picked : [] }
      : { ...was, own: many && was.own, picked: !many ? [value] : was.picked.includes(value) ? was.picked.filter((v) => v !== value) : [...was.picked, value] };
  return { ...form, [q.id]: next };
}

/** The answers as Core takes them, in the questions' order: one without an answer is left out. */
export function answersOf(questions: readonly Question[], form: Form): QuestionAnswer[] {
  return questions.flatMap((q) => {
    const f = filled(form, q.id);
    const picked = (q.options ?? []).map((o) => o.value).filter((v) => f.picked.includes(v));
    const text = q.kind === "text" || f.own ? f.text : "";
    if (!picked.length && !text.trim()) return [];
    return [{ id: q.id, ...(picked.length ? { picked } : {}), ...(text.trim() ? { text } : {}) }];
  });
}

/** Every question that must have an answer has one. */
export function complete(questions: readonly Question[], form: Form): boolean {
  const given = new Set(answersOf(questions, form).map((a) => a.id));
  return questions.every((q) => !q.required || given.has(q.id));
}

/** An option's mark: a check in a box when several may be picked, in a ring when one. */
function Mark(props: { many: boolean; on: boolean }) {
  return (
    <View style={{ width: icon.box, height: icon.box, flexShrink: 0, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: props.on ? token("foreground") : hairline(), borderRadius: props.many ? radius.key : icon.box / 2 }}>
      {props.on ? <Icon glyph="check" size="small" variant="current" label={null} /> : null}
    </View>
  );
}

/** What the number keys mark in question `q`, in order: its options, then the user's own words. */
export const choices = (q: Question): (string | null)[] => (q.kind === "text" ? [] : [...(q.options ?? []).map((o) => o.value), ...(q.custom ? [null] : [])]);

/** The questions of an agent's form, one at a time under a row of tabs when there are several, a tab checked once its question is answered; each has its options one a row, numbered, the user's own words last. */
export function Questions(props: { questions: readonly Question[]; at: () => number; onAt: (at: number) => void; form: () => Form; off: () => boolean; onForm: (next: Form) => void; onMark: (q: Question, value: string | null) => void; ownRef: (input: InputRef | undefined) => void }) {
  const write = (q: Question, text: string) => props.onForm({ ...props.form(), [q.id]: { ...filled(props.form(), q.id), text } });
  const given = (q: Question) => answersOf([q], props.form()).length > 0;
  return (
    <View testID="questions" style={{ gap: space(3) }}>
      {props.questions.length > 1 ? (
        <View role="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: space(1) }}>
          {props.questions.map((q, i) => {
            const on = () => props.at() === i;
            return (
              <View
                testID={`question-tab:${q.id}`}
                role="tab"
                accessibilityLabel={q.header ?? q.text}
                accessibilityState={{ selected: on(), checked: given(q) }}
                focusable
                onPress={() => props.onAt(i)}
                activeStyle={press()}
                focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: -2 }}
                class={on() ? "text-foreground" : "text-muted-foreground"}
                style={{ maxWidth: space(40), minHeight: platform.desktop ? row.control : space(11), flexDirection: "row", alignItems: "center", gap: space(1), paddingHorizontal: space(2), borderRadius: radius.control, backgroundColor: on() ? token("muted") : "transparent", ...tactile("background-color, transform") }}
              >
                {given(q) ? <Icon glyph="check" size="small" variant="current" label={null} /> : null}
                <Text class={on() ? "truncate text-foreground" : "truncate text-muted-foreground"} style={{ flexShrink: 1, fontSize: type.small.size, lineHeight: type.small.line }}>
                  {q.header ?? q.text}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
      {(() => {
        const q = props.questions[props.at()];
        // Told once per change, so writing does not make the field anew.
        const writes = computed(() => q.kind === "text" || (q.custom === true && filled(props.form(), q.id).own));
        return (
          <View testID={`question:${q.id}`} role={q.kind === "single" ? "radiogroup" : "group"} accessibilityLabel={q.text} style={{ gap: space(1) }}>
            {q.header && props.questions.length === 1 ? (
              <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                {q.header}
              </Text>
            ) : null}
            <Text class="text-card-foreground" style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
              {q.text}
            </Text>
            {choices(q).map((value, i) => {
              const option = q.options?.find((o) => o.value === value);
              const on = () => (value === null ? filled(props.form(), q.id).own : filled(props.form(), q.id).picked.includes(value));
              return (
                <OptionRow
                  testID={value === null ? `question-own:${q.id}` : `question-option:${q.id}:${value}`}
                  role={q.kind === "multi" ? "checkbox" : "radio"}
                  label={option?.label ?? t("composer.question.custom")}
                  about={option?.description}
                  number={i < 9 ? i + 1 : null}
                  mark={<Mark many={q.kind === "multi"} on={on()} />}
                  checked={on()}
                  off={props.off()}
                  onPress={() => props.onMark(q, value)}
                />
              );
            })}
            {writes() ? (
              <View style={{ borderWidth: 1, borderColor: hairline(), borderRadius: radius.control, paddingHorizontal: space(2), paddingVertical: space(1.5) }}>
                <Input
                  ref={props.ownRef}
                  testID={`question-text:${q.id}`}
                  multiline={!q.secret}
                  masked={q.secret}
                  accessibilityLabel={q.text}
                  value={filled(props.form(), q.id).text}
                  disabled={props.off()}
                  onChange={(e) => write(q, e.value)}
                  class="text-card-foreground"
                  style={{ fontSize: type.body.size, lineHeight: type.body.line, minHeight: type.body.line, maxHeight: type.body.line * lines.max, caretColor: token("ring") }}
                />
              </View>
            ) : null}
          </View>
        );
      })()}
    </View>
  );
}
