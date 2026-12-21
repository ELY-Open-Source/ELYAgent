import { cleanup, computed, createAnimatedValue, reduceMotion, signal, Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import { agentChoices, agentKey, draftPermission, offersPlan, type AgentChoice } from "../composer/model";
import { Picker } from "../composer/Picker";
import { failureText } from "../panel/files";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Automation } from "../protocol/Automation";
import type { Dirs } from "../protocol/Dirs";
import type { Permission } from "../protocol/Permission";
import { FolderPicker } from "../session/FolderPicker";
import { ActionKey, configurable, InlineInput, SegmentedPill, TogglePill } from "../settings/controls";
import { duration, fade, nudge, slide } from "../ui/motion";
import { space, type } from "../ui/tokens";
import { DAY_KEY, fromForm, toForm, type Form, type RuleKind } from "./model";

export type EditorProps = {
  testID: string;
  machine: string;
  /** The automation being edited; null for a new one. */
  automation: Automation | null;
  fresh: Pick<Form, "dir" | "agent" | "model" | "permission">;
  agents: () => readonly AgentInfo[];
  /** No agents.list runs and none answered since the machine's last failure or its return: opening the agent menu, or pressing it empty, asks again. */
  agentsMissing: () => boolean;
  loadAgents: () => void;
  used: () => readonly string[];
  online: () => boolean;
  list: (path: string | null) => Promise<Dirs>;
  onSave: (a: Automation) => Promise<unknown>;
  onRun?: () => Promise<unknown>;
  onDelete?: () => Promise<unknown>;
  onClose: () => void;
  /** A save, run or delete is in flight. */
  onBusy?: (on: boolean) => void;
};

const PERMISSIONS: readonly Permission[] = ["auto", "ask", "plan"];
const KINDS: readonly RuleKind[] = ["once", "every", "daily"];
const label = { fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight } as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight } as const;

function Field(props: { title: string; children: JSX.Element }) {
  return (
    <View style={{ gap: space(1) }}>
      <Text class="text-muted-foreground" style={label}>
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

const NEW: Omit<Automation, "name" | "prompt" | "dir" | "agent" | "goal" | "rule"> = { id: "", enabled: true, creator: { kind: "person" } };

/** An automation's fields edited in place under its row (PRD 自动化页), or a new one's. */
export function Editor(props: EditorProps) {
  const form = signal<Form>(toForm(props.automation, props.fresh, new Date()));
  const busy = (on: boolean) => {
    working.set(on);
    props.onBusy?.(on);
  };
  const problem = signal<string | null>(null);
  const started = signal(false);
  const confirming = signal(false);
  const working = signal(false);
  const shown = createAnimatedValue(0);
  void (reduceMotion() ? fade(shown, 1) : slide(shown, 1, duration("sheet")));

  const edit = (change: Partial<Form>) => {
    form.set({ ...form(), ...change });
    problem.set(null);
    started.set(false);
    confirming.set(false);
  };
  const off = () => working() || !props.online();
  const choices = () => {
    const out: AgentChoice[] = [];
    for (const c of agentChoices(props.agents())) {
      if (c.model !== null && !out.some((o) => o.agent === c.agent)) out.push({ ...c, value: agentKey(c.agent, null), model: null, label: t("automations.model.default"), display: c.group ?? c.agent });
      out.push(c);
    }
    return out;
  };
  const chosen = () => choices().find((c) => c.agent === form().agent && c.model === form().model) ?? null;
  const shownAgent = () => chosen()?.display ?? [form().agent, form().model].filter(Boolean).join(" / ");
  /** Kept apart from the fields so typing in one does not remake the rule's inputs. */
  const kind = computed(() => form().kind);
  const caps = () => props.agents().find((a) => a.decl.id === form().agent)?.caps;
  const permission = () => draftPermission(form().permission, caps());

  /** An editor taken off screen while its action was in flight closes nothing when it ends. */
  let gone = false;
  cleanup(() => (gone = true));
  const act = async (what: "save" | "run" | "delete", run: () => Promise<unknown>) => {
    busy(true);
    problem.set(null);
    started.set(false);
    try {
      await run();
      if (what === "run") started.set(true);
      else if (!gone) props.onClose();
    } catch (e) {
      console.error(`automations: ${what} on ${props.machine} failed: ${e}`);
      problem.set(t(`automations.${what}.failed`, { reason: failureText(e) }));
    } finally {
      busy(false);
    }
  };
  const save = () => {
    const base = props.automation ?? { ...NEW, name: "", prompt: "", dir: "", agent: "", goal: false, rule: { kind: "every", minutes: 60 } };
    const made = fromForm(form(), base);
    if ("invalid" in made) return problem.set(t(made.invalid as Parameters<typeof t>[0]));
    void act("save", () => props.onSave({ ...made.automation, permission: permission() }));
  };
  const remove = () => {
    if (!confirming()) return confirming.set(true);
    void act("delete", props.onDelete!);
  };

  /** Wide enough for `chars` digits whole: the inline input's paddings, borders and caret, then 0.62 em a digit. */
  const digits = (chars: number) => space(7) + Math.ceil(chars * type.body.size * 0.62);
  const input = (testID: string, key: "name" | "date" | "time" | "minutes", title: string, placeholder?: string) => (
    <InlineInput testID={testID} insideCard accessibilityLabel={title} placeholder={placeholder} value={() => form()[key]} disabled={off()} onChange={(v) => edit({ [key]: v })} onSubmit={save} />
  );

  return (
    <View testID={props.testID} style={{ gap: space(3), padding: space(3), opacity: shown, translate: reduceMotion() ? undefined : [0, nudge(shown)] }}>
      {configurable ? (
        <>
          <Field title={t("automations.field.name")}>{input("automation-name", "name", t("automations.field.name"))}</Field>
          <Field title={t("automations.field.prompt")}>
            <InlineInput testID="automation-prompt" insideCard multiline minHeight={space(16)} maxHeight={space(60)} accessibilityLabel={t("automations.field.prompt")} value={() => form().prompt} disabled={off()} onChange={(prompt) => edit({ prompt })} />
          </Field>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(3) }}>
            <Field title={t("automations.field.folder")}>
              <FolderPicker testID="automation-dir" placement="bottom" machine={() => props.machine} used={props.used} value={() => form().dir} disabled={off} list={props.list} onSelect={(dir) => edit({ dir })} />
            </Field>
            <Field title={t("automations.field.agent")}>
              <Picker
                testID="automation-agent"
                placement="bottom"
                label={() => t("automations.field.agent")}
                display={shownAgent}
                empty={() => t("composer.agent.none")}
                items={choices}
                value={() => chosen()?.value ?? null}
                disabled={off}
                onOpen={props.loadAgents}
                onEmptyPress={props.loadAgents}
                canRecover={props.agentsMissing}
                onSelect={(value) => {
                  const c = choices().find((x) => x.value === value);
                  if (c) edit({ agent: c.agent, model: c.model });
                }}
              />
            </Field>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(3) }}>
            <SegmentedPill
              items={PERMISSIONS.filter((p) => p !== "plan" || offersPlan(caps())).map((p) => ({ id: p, label: () => t(`composer.permission.${p}`), testID: `automation-permission:${p}`, disabled: off }))}
              value={permission}
              onChange={(permission) => edit({ permission })}
            />
            <TogglePill testID="automation-goal" label={t("composer.goal")} checked={() => form().goal} disabled={off} onChange={(goal) => edit({ goal })} />
          </View>
          <Field title={t("automations.field.rule")}>
            <View style={{ gap: space(2) }}>
              <SegmentedPill items={KINDS.map((k) => ({ id: k, label: () => t(`automations.kind.${k}`), testID: `automation-kind:${k}`, disabled: off }))} value={() => form().kind} onChange={(kind) => edit({ kind })} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(2) }}>
                {kind() === "once" ? <View style={{ width: digits(10) }}>{input("automation-date", "date", t("automations.kind.once"), t("automations.at.date"))}</View> : null}
                {kind() === "every" ? (
                  <>
                    <View style={{ width: digits(6) }}>{input("automation-minutes", "minutes", t("automations.every.unit"))}</View>
                    <Text class="text-muted-foreground" style={small}>
                      {t("automations.every.unit")}
                    </Text>
                  </>
                ) : (
                  <View style={{ width: digits(5) }}>{input("automation-time", "time", t("automations.field.rule"), t("automations.at.time"))}</View>
                )}
                {kind() === "daily"
                  ? DAY_KEY.map((key, i) => (
                      <TogglePill
                        testID={`automation-day:${i + 1}`}
                        label={t(key)}
                        checked={() => form().days.includes(i + 1)}
                        disabled={off}
                        onChange={(on) => edit({ days: on ? [...form().days, i + 1] : form().days.filter((d) => d !== i + 1) })}
                      />
                    ))
                  : null}
              </View>
              {kind() === "daily" ? (
                <Text class="text-muted-foreground" style={small}>
                  {t("automations.days.hint")}
                </Text>
              ) : null}
            </View>
          </Field>
        </>
      ) : null}
      {problem() !== null ? (
        <Text testID="automation-error" role="alert" class="text-destructive" style={small}>
          {problem()!}
        </Text>
      ) : null}
      {started() ? (
        <Text testID="automation-started" class="text-muted-foreground" style={small}>
          {t("automations.run.started")}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
        {configurable ? <ActionKey testID="automation-save" label={t("automations.save")} variant="primary" disabled={off()} onPress={save} /> : null}
        <ActionKey testID="automation-cancel" label={t("automations.cancel")} insideCard disabled={working()} onPress={props.onClose} />
        {props.onRun ? <ActionKey testID="automation-run" label={t("automations.run")} insideCard icon="play" disabled={off()} onPress={() => void act("run", props.onRun!)} /> : null}
        {props.onDelete && configurable ? <ActionKey testID="automation-delete" label={t(confirming() ? "automations.delete.confirm" : "automations.delete")} variant="danger" disabled={off()} onPress={remove} /> : null}
      </View>
    </View>
  );
}
