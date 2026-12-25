import { cleanup, computed, createAnimatedValue, platform, reduceMotion, signal, Text, token, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { toFilesError, type DiffFile, type FilesError } from "../panel/files";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { ActionKey, rowFocus, rowHover } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, NUDGE, nudge, slide, tactile } from "../ui/motion";
import { Breath, Shimmer } from "../ui/running";
import { dim, icon, radius, space, type } from "../ui/tokens";
import { FADE, mono, Panel, PART_GAP, ROW_HEIGHT, said, small, type BlockOf, type Toggles } from "./Calls";
import { clip, duration as took, stuckReason, type Changes } from "./model";
import { USED, type Worked } from "./lines";

/** Space between the thread's blocks. */
export const BLOCK_GAP = platform.desktop ? space(4) : space(5);
export function ConsultBlock(props: { block: BlockOf<"consult">; online: () => boolean; onOpen: (role: string) => void }) {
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


/** The local clock time `at` falls on, as HH:MM. */
export const clock = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** `ms` in hours and minutes, rounded up, at least a minute. */
const left = (ms: number): string => {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  return [h ? t("time.ago.hours", { n: h }) : null, m ? t("time.ago.minutes", { n: m }) : null].filter(Boolean).join(" ");
};

/** The live line while a turn waits to be tried again: when, or with a usage limit used up how long until then. */
export function RetryWait(props: { at: () => number; limit: () => boolean }) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(timer));
  // Computed, so that the row is drawn again only when the minute changes.
  const line = computed(() => (props.limit() ? t("flow.limit.waiting", { t: left(props.at() - now()) }) : t("flow.retry.waiting", { time: clock(props.at()) })));
  return (
    <View testID="retry-wait" style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: ROW_HEIGHT, paddingTop: PART_GAP }}>
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
        <Icon glyph="loop" variant="muted" size="small" label={null} />
      </View>
      <Shimmer testID="retry-wait-line">
        <Text class="text-muted-foreground" style={{ flex: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
          {line()}
        </Text>
      </Shimmer>
    </View>
  );
}

/** What the agent thought, set apart from its replies by a rule and italics. */
export function ThoughtBlock(props: { block: BlockOf<"thought"> }) {
  return (
    <View testID={props.block().key} selectable style={{ borderLeftWidth: 2, borderColor: token("border"), paddingLeft: space(2) }}>
      <Text class="text-muted-foreground" style={{ ...small, fontStyle: "italic" }}>
        {props.block().text}
      </Text>
    </View>
  );
}

/** How long without an event the agent counts as still. */
const STILL = 120_000;

/** The last line while the thread runs, glowing: thinking or working, and for how long; or for how many minutes nothing came. */
export function Working(props: { thinking: () => boolean; since: () => number | null; still: () => number | null }) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(timer));
  const quiet = computed(() => {
    const at = props.still();
    return at === null || now() - at < STILL ? null : Math.floor((now() - at) / 60_000);
  });
  const ran = () => {
    const since = props.since();
    return since !== null && now() - since >= 1000 ? said(took(now() - since)) : null;
  };
  return (
    <View testID="working" style={{ flexDirection: "row", paddingTop: BLOCK_GAP - PART_GAP }}>
      <Shimmer>
        <Text class="text-muted-foreground" style={{ ...smallStrong, numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
          {[quiet() !== null ? t(quiet() === 1 ? "flow.idle.one" : "flow.idle.other", { n: quiet()! }) : t(props.thinking() ? "flow.work.thinking" : "flow.work.running"), ran()].filter(Boolean).join(" · ")}
        </Text>
      </Shimmer>
    </View>
  );
}

/** The tokens a turn used, one count after another. */
function UsedCounts(props: { line: () => Worked; toggles: Toggles }) {
  const fresh = props.toggles.takeFresh(untracked(props.line).key);
  const shown = createAnimatedValue(fresh ? 0 : 1);
  if (fresh) void (reduceMotion() ? shown.timing(1, { duration: FADE }) : slide(shown, 1, duration("sheet")));
  return (
    <View testID={`used:${props.line().key}`} selectable style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", columnGap: space(4), opacity: shown }}>
      {USED.flatMap((k) => {
        const n = props.line().used?.[k];
        return n === undefined ? [] : [<Text class="text-muted-foreground" style={{ ...small, fontVariant: ["tabular-nums"] }}>{t(`flow.usage.${k}`, { n: n.toLocaleString() })}</Text>];
      })}
    </View>
  );
}

/** A finished turn's time on a rule, between its work and its answer; a press lists the tokens it used, where the agent told them apart. */
export function WorkedRow(props: { line: () => Worked; toggles: Toggles; onToggle: () => void }) {
  const has = () => props.line().used !== null;
  const open = () => has() && props.toggles.open().has(props.line().key);
  const rule = () => <View style={{ flex: 1, height: 1, backgroundColor: token("border") }} />;
  return (
    <View testID={props.line().key}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: ROW_HEIGHT }}>
        {rule()}
        <View
          testID={has() ? `use:${props.line().key}` : undefined}
          role={has() ? "button" : undefined}
          accessibilityState={has() ? { expanded: open() } : undefined}
          focusable={has()}
          onPress={has() ? props.onToggle : undefined}
          hitSlop={platform.desktop ? undefined : 6}
          hoverStyle={has() ? { backgroundColor: rowHover() } : undefined}
          focusVisibleStyle={{ backgroundColor: rowFocus() }}
          style={{ flexDirection: "row", alignItems: "center", gap: space(1), borderRadius: radius.control, paddingHorizontal: has() ? space(1) : 0 }}
        >
          <Text class="text-muted-foreground" style={small}>
            {t("flow.worked", { t: said(took(props.line().ms)) })}
          </Text>
          {has() ? (
            <View style={{ rotate: open() ? "0deg" : "-90deg" }}>
              <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
            </View>
          ) : null}
        </View>
        {rule()}
      </View>
      {open() ? <UsedCounts line={props.line} toggles={props.toggles} /> : null}
    </View>
  );
}

const card = { paddingVertical: space(2), gap: space(1) } as const;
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
export function PlanCard(props: { block: BlockOf<"plan">; live: () => boolean }) {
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
export function NoteRow(props: { testID: string; glyph: "check" | "alert" | "close"; title: string; detail: string | null }) {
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
export type Changed = { files: readonly DiffFile[] } | { error: FilesError } | null;

const count = (key: "files.diff.added" | "files.diff.removed", n: number) => t(key).replace("{n}", String(n));

/** A file's diff as text with its signs, its notes first, a line ending in CRLF marked as the files view marks it. */
const diffText = (file: DiffFile) => [...file.notes, ...file.lines.map((l) => (l.sign === "@" || l.sign === "\\" ? l.text : l.sign + l.text) + (l.crlf ? "␍" : ""))].join("\n");

/** The files a finished turn changed with their added and removed lines; a file opens to its diff. It fades in once when its read lands, from its first layout, as a list cell draws nothing it animates before. */
export function ChangesCard(props: { row: () => Changes; changed: () => Changed; fresh: boolean; isOpen: (path: string) => boolean; onToggle: (path: string) => void }) {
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

export function StuckFooter(props: { events: () => readonly ThreadEvent[]; canContinue: () => boolean; onContinue: () => void }) {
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
