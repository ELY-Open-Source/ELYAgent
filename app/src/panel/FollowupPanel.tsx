import { computed, reduceMotion, signal, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import { sendKeys, type SendKey } from "../commands/shortcuts";
import { pastFrame } from "../composer/Attachments";
import { ComposerKey } from "../composer/Composer";
import { DEFAULT_LEVEL, modelChoicesForAgent, modelName, modelSpoken } from "../composer/model";
import { Picker } from "../composer/Picker";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Answer } from "../protocol/Answer";
import type { Choice } from "../protocol/Choice";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import { Input, List, Spinner, TextView } from "../ui/kit";
import { lines, markdown, space, type } from "../ui/tokens";
import { filesTargetKey, type FilesTarget } from "./files";
import type { FollowupEntry, FollowupPick, FollowupStore } from "./followup";
import { PANEL_GAP } from "./model";

export type FollowupPanelProps = {
  /** Machine and session owning the follow-up history and draft; null when no session is selected. */
  target: () => FilesTarget | null;
  store: FollowupStore;
  online: () => boolean;
  /** Whether the session's agent can fork, from its capabilities; null when they are unknown. */
  forkable: () => boolean | null;
  onAsk: (target: FilesTarget, question: string, earlier: FollowupTurn[], pick: FollowupPick) => Promise<Answer>;
  /** The machine's agents, for the session agent's enabled models. */
  agents: () => readonly AgentInfo[];
  /** The session's agent, model and level. */
  agent: () => string | null;
  model: () => string | null;
  level: () => string | null;
  /** The thought levels known for the agent's `model`. */
  levels: (agent: string, model: string | null) => readonly Choice[];
  /** The desktop's send key (null: return types a line break). */
  sendKey: () => SendKey | null;
};

const ANSWER_TEXT = {
  ...markdown,
  root: { fontSize: type.small.size, fontWeight: type.small.weight, lineHeight: type.small.line },
  heading: { fontSize: type.body.size, fontWeight: type.bodyStrong.weight, lineHeight: type.body.line },
} as const;

function FollowupRow(props: { entry: () => FollowupEntry }) {
  const status = computed(() => props.entry().status);
  const tokens = computed(() => props.entry().tokens);
  const error = computed(() => props.entry().error);

  return (
    <View testID={`followup-item-${props.entry().id}`} style={{ gap: space(2) }}>
      <View
        class="bg-muted"
        selectable
        style={{
          alignSelf: "flex-end",
          maxWidth: "85%",
          paddingHorizontal: space(3),
          paddingVertical: space(2),
          borderRadius: space(1),
        }}
      >
        <Text
          testID={`followup-question-${props.entry().id}`}
          class="text-foreground"
          style={{ fontSize: type.small.size, fontWeight: type.smallStrong.weight, lineHeight: type.small.line }}
        >
          {props.entry().question}
        </Text>
      </View>
      {status() === "pending" ? (
        <View testID={`followup-pending-${props.entry().id}`} style={{ paddingVertical: space(1) }}>
          <Spinner label={t("status.running")} variant="dots" size="small" />
        </View>
      ) : null}
      {status() === "answered" ? (
        <View style={{ gap: space(1) }}>
          <TextView
            testID={`followup-answer-${props.entry().id}`}
            markdown={props.entry().answer ?? ""}
            selectable
            styles={ANSWER_TEXT}
          />
          {tokens() !== null ? (
            <Text
              testID={`followup-tokens-${props.entry().id}`}
              class="text-muted-foreground"
              style={{ fontSize: type.small.size, lineHeight: type.small.line }}
            >
              {t("followup.tokens", { count: tokens()! })}
            </Text>
          ) : null}
        </View>
      ) : null}
      {status() === "failed" && error() !== null ? (
        <View selectable style={{ gap: space(1) }}>
          <Text
            testID={`followup-error-${props.entry().id}`}
            class={error()!.unavailable ? "text-muted-foreground" : "text-destructive"}
            style={{
              fontSize: type.small.size,
              fontWeight: error()!.unavailable ? type.small.weight : type.smallStrong.weight,
              lineHeight: type.small.line,
            }}
          >
            {t(error()!.key)}
          </Text>
          {error()!.raw !== null ? (
            <Text
              testID={`followup-error-detail-${props.entry().id}`}
              class="text-muted-foreground"
              style={{ fontSize: type.small.size, lineHeight: type.small.line }}
            >
              {error()!.raw}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Follow-up mode inside the panel: asks against the main session's fork, carries earlier Q&A, and renders token usage or failures. */
export function FollowupPanel(props: FollowupPanelProps) {
  const key = computed(() => filesTargetKey(props.target()));
  const entries = computed(() => props.store.entries(key()));
  const draft = computed(() => props.store.draft(key()));
  const noFork = () => props.forkable() === false;
  const disabled = () => !props.online() || props.target() === null || noFork();
  const tooLong = computed(() => pastFrame(draft(), 0));
  const canAsk = () => !disabled() && !tooLong() && draft().trim().length > 0;

  const pick = () => props.store.pick(key());
  const setPick = (next: FollowupPick) => props.store.setPick(key(), next);
  const modelItems = () => modelChoicesForAgent(props.agents(), props.agent()).map((c) => ({ value: c.model!, label: c.label, spoken: c.spoken }));
  const shownModel = () => pick().model ?? props.model();
  const catalog = () => props.agents().find((a) => a.decl.id === props.agent())?.catalog;
  const levels = computed(() => {
    const agent = props.agent();
    return agent ? props.levels(agent, shownModel()) : [];
  });
  /** The picked level, else the session's while its model is kept. */
  const shownLevel = () => pick().level ?? (pick().model === null ? props.level() : null);
  const levelDisplay = () => {
    const cur = shownLevel();
    return cur ? (levels().find((l) => l.id === cur)?.name || cur) : "";
  };

  const focused = signal(false);
  const submit = () => {
    if (!canAsk()) return;
    const target = props.target();
    if (!target) return;
    const question = draft();
    const chosen = pick();
    void props.store.ask(filesTargetKey(target), question, (q, earlier) =>
      props.onAsk(target, q, earlier, chosen),
    );
  };

  const returns = sendKeys(props.sendKey, focused, submit);

  return (
    <View testID="followup-panel" class="flex-1" style={{ minHeight: 0, gap: PANEL_GAP }}>
      {entries().length > 0 ? (
        <List
          testID="followup-list"
          class="flex-1"
          each={entries()}
          keyExtractor={(e) => e.key}
          initialScrollAtEnd
          alignment="bottom"
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: space(10), animated: !reduceMotion() }}
          contentStyle={{ gap: PANEL_GAP }}
        >
          {(entry) => <FollowupRow entry={entry} />}
        </List>
      ) : (
        <View class="flex-1" />
      )}
      {noFork() ? (
        <Text testID="followup-no-fork" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t("followup.unavailable.no_fork")}
        </Text>
      ) : null}
      {modelItems().length > 0 || levels().length > 0 || shownLevel() !== null ? (
        <View testID="followup-pickers" style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
          {modelItems().length > 0 ? (
            <Picker
              testID="followup-model"
              label={() => t("composer.model")}
              display={() => (shownModel() ? modelName(catalog(), shownModel()!) : "")}
              spoken={() => (shownModel() ? modelSpoken(catalog(), shownModel()!) : null)}
              empty={() => t("composer.model")}
              items={modelItems}
              value={shownModel}
              disabled={disabled}
              onSelect={(v) => setPick({ model: v === props.model() ? null : v, level: null })}
              resetKey={key}
              online={props.online}
            />
          ) : null}
          {levels().length > 0 || shownLevel() !== null ? (
            <Picker
              testID="followup-level"
              label={() => t("composer.level")}
              display={levelDisplay}
              empty={() => t("composer.level")}
              items={() => [{ value: DEFAULT_LEVEL, label: t("composer.level.default") }, ...levels().map((l) => ({ value: l.id, label: l.name || l.id }))]}
              value={() => shownLevel() ?? DEFAULT_LEVEL}
              disabled={disabled}
              onSelect={(v) => setPick({ ...pick(), level: v === DEFAULT_LEVEL ? null : v })}
              resetKey={key}
              online={props.online}
            />
          ) : null}
        </View>
      ) : null}
      {tooLong() ? (
        <Text testID="followup-too-long" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t("panel.followup.frame")}
        </Text>
      ) : null}
      <View testID="followup-bar" style={{ flexDirection: "row", alignItems: "flex-end", gap: space(2), flexShrink: 1, minHeight: 0 }}>
        <Input
          testID="followup-input"
          multiline
          accessibilityLabel={t("followup.input")}
          placeholder={t("followup.placeholder")}
          value={draft()}
          disabled={disabled()}
          submitBehavior={returns()}
          onSubmit={submit}
          onFocus={() => focused.set(true)}
          onBlur={() => focused.set(false)}
          onChange={(e) => props.store.setDraft(key(), e.value)}
          class="text-card-foreground"
          style={{
            flex: 1,
            minWidth: 0,
            alignSelf: "stretch",
            fontSize: type.body.size,
            lineHeight: type.body.line,
            minHeight: type.body.line * lines.min,
            maxHeight: type.body.line * lines.max,
            placeholderColor: token("muted-foreground"),
            caretColor: token("ring"),
          }}
        />
        <ComposerKey testID="followup-ask" glyph="send" label={() => t("followup.ask")} enabled={canAsk} primary={false} onPress={submit} />
      </View>
    </View>
  );
}
