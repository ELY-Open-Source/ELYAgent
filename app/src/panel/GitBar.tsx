import { cleanup, effect, openUrl, signal, Text, View, type Signal } from "nsh";
import { t } from "nsh/i18n";
import { Failed } from "../net/core";
import type { GitAction } from "../protocol/GitAction";
import type { GitState } from "../protocol/GitState";
import type { PrState } from "../protocol/PrState";
import { ActionKey, hairline, InlineInput } from "../settings/controls";
import { Spinner } from "../ui/kit";
import { space, type } from "../ui/tokens";
import { failureText, filesTargetKey, type FilesTarget } from "./files";

export const PR_STATE_KEY = {
  open: "git.pr.state.open",
  draft: "git.pr.state.draft",
  merged: "git.pr.state.merged",
  closed: "git.pr.state.closed",
} as const satisfies Record<PrState, string>;

const FAILED_KEY = {
  status: "git.status.failed",
  commit: "git.commit.failed",
  push: "git.push.failed",
  pr: "git.pr.failed",
} as const satisfies Record<GitAction["kind"], string>;

type Write = Exclude<GitAction, { kind: "status" }>;

export type GitBarProps = {
  target: () => FilesTarget | null;
  online: () => boolean;
  /** Core refuses writes while the session's turn runs. */
  running: () => boolean;
  /** Changes when a turn starts or ends, so the state is read again. */
  stamp: () => string;
  /** The PR title offered first: the session's title. */
  title: () => string;
  onGit: (target: FilesTarget, action: GitAction) => Promise<GitState | null>;
  onOpenUrl?: (url: string) => Promise<{ opened: boolean }>;
};

type Draft = { message: Signal<string>; form: Signal<boolean>; prTitle: Signal<string>; prBody: Signal<string> };
/** Each session's unsent commit message and PR form, kept while the app runs and shared by every bar showing it. */
const drafts = new Map<string, Draft>();
const draftOf = (key: string): Draft => {
  let d = drafts.get(key);
  if (!d) {
    d = { message: signal(""), form: signal(false), prTitle: signal(""), prBody: signal("") };
    drafts.set(key, d);
  }
  return d;
};

const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** The session folder's branch with commit, push and pull request actions, through Core's `session.git`; nothing outside git, which the changes above it say. */
export function GitBar(props: GitBarProps) {
  const state = signal<GitState | null>(null);
  const none = signal(false);
  /** A failed read, cleared by the next read; a failed write, cleared when the next write starts. */
  const readError = signal<string | null>(null);
  const writeError = signal<string | null>(null);
  /** The write in flight; reads run beside it and are dropped once it starts. */
  const busy = signal<Write["kind"] | null>(null);
  const reading = signal(false);
  const draft = () => draftOf(filesTargetKey(props.target()));
  const message = Object.assign(() => draft().message(), { set: (v: string) => draft().message.set(v) });
  const form = Object.assign(() => draft().form(), { set: (v: boolean) => draft().form.set(v) });
  const prTitle = Object.assign(() => draft().prTitle(), { set: (v: string) => draft().prTitle.set(v) });
  const prBody = Object.assign(() => draft().prBody(), { set: (v: string) => draft().prBody.set(v) });
  let readFor = "";
  let reads = 0;
  let writes = 0;
  let shown = "";
  /** Clears what a finished commit or PR used in its session's draft, wherever that session is shown, unless it was edited since. */
  const settle = (key: string, action: Write) => {
    const d = draftOf(key);
    if (action.kind === "commit" && d.message() === action.message) d.message.set("");
    if (action.kind === "pr" && d.prTitle() === action.title && d.prBody() === action.body) d.form.set(false);
  };
  cleanup(() => {
    reads++;
    writes++;
  });

  /** The message for a failure, or null when the folder is not in git. */
  const failed = (kind: GitAction["kind"], target: FilesTarget, err: unknown): string | null => {
    console.error(`git: ${kind} failed for ${filesTargetKey(target)}: ${err}`);
    if (err instanceof Failed && err.failure.kind === "no_git") {
      none.set(true);
      state.set(null);
      return null;
    }
    none.set(false);
    return t(FAILED_KEY[kind], { reason: failureText(err) });
  };

  const read = async (target: FilesTarget) => {
    const id = ++reads;
    reading.set(true);
    try {
      const next = await props.onGit(target, { kind: "status" });
      if (id !== reads) return;
      if (next === null) throw new Error("Core sent no state for a status read");
      state.set(next);
      none.set(false);
      readError.set(null);
    } catch (err) {
      if (id === reads) readError.set(failed("status", target, err));
      else console.error(`git: a dropped status read failed for ${filesTargetKey(target)}: ${err}`);
    } finally {
      if (id === reads) reading.set(false);
    }
  };

  const write = async (action: Write) => {
    const target = props.target();
    if (!target || !props.online() || props.running() || busy() !== null) return;
    const id = ++writes;
    const key = filesTargetKey(target);
    reads++;
    reading.set(false);
    busy.set(action.kind);
    writeError.set(null);
    let unread = false;
    try {
      const next = await props.onGit(target, action);
      if (id !== writes) {
        settle(key, action);
        return;
      }
      if (next === null) {
        console.error(`git: ${action.kind} succeeded for ${filesTargetKey(target)} but Core could not read the state again; reading it`);
        unread = true;
      } else {
        state.set(next);
        none.set(false);
      }
      settle(key, action);
    } catch (err) {
      if (id === writes) {
        writeError.set(failed(action.kind, target, err));
        unread = true;
      } else console.error(`git: a dropped ${action.kind} failed for ${filesTargetKey(target)}: ${err}`);
    } finally {
      if (id === writes) {
        if (unread) readFor = "";
        busy.set(null);
      }
    }
  };

  effect(() => {
    const target = props.target();
    const key = filesTargetKey(target);
    const at = `${key}:${props.stamp()}`;
    if (key !== shown) {
      shown = key;
      readFor = "";
      reads++;
      writes++;
      state.set(null);
      none.set(false);
      readError.set(null);
      writeError.set(null);
      busy.set(null);
      reading.set(false);
    }
    if (!props.online()) {
      readFor = "";
      return;
    }
    if (busy() !== null || at === readFor || !target) return;
    readFor = at;
    void read(target);
  });

  const openPr = (url: string) => {
    (props.onOpenUrl ?? openUrl)(url)
      .then((res) => {
        if (!res.opened) console.error(`git: opening ${url} returned opened=false`);
      })
      .catch((e: unknown) => console.error(`git: opening ${url} failed: ${e}`));
  };

  const off = () => busy() !== null || !props.online() || props.running();
  const commit = () => {
    const branch = state()?.branch;
    if (message().trim().length > 0 && branch) void write({ kind: "commit", message: message(), branch });
  };
  const st = () => state();
  const canPush = () => {
    const s = st();
    return s !== null && s.branch !== null && (s.upstream === null || s.ahead > 0);
  };
  const canPr = () => {
    const s = st();
    return s !== null && s.branch !== null && s.upstream !== null && s.ahead === 0 && s.pr_error === null && (s.pr === null || s.pr.state === "merged" || s.pr.state === "closed");
  };
  const counts = () => {
    const s = st()!;
    const parts = [s.changed > 0 ? t("git.changed", { n: s.changed }) : t("git.clean")];
    if (s.branch !== null && s.upstream === null) parts.push(t("git.unpublished"));
    else if (s.ahead > 0) parts.push(t("git.ahead", { n: s.ahead }));
    return parts.join(" · ");
  };

  return (
    <>
      {none() ? null : (
        <View testID="git-bar" style={{ gap: space(2), paddingTop: space(2), borderTopWidth: 1, borderColor: hairline() }}>
          {st() === null ? (
            <View testID="git-loading" style={{ flexDirection: "row", alignItems: "center", minHeight: space(6) }}>
              {reading() ? <Spinner label={t("files.loading")} variant="dots" size="small" /> : null}
            </View>
          ) : (
            <>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                <Text testID="git-branch" class="text-foreground" style={{ ...small, fontWeight: type.smallStrong.weight, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>
                  {st()!.branch ?? t("git.branch.detached")}
                </Text>
                <Text testID="git-counts" class="text-muted-foreground" style={{ ...small, flexShrink: 0, numberOfLines: 1 }}>
                  {counts()}
                </Text>
                <View style={{ flex: 1 }} />
                {busy() !== null || reading() ? <Spinner label={t("files.loading")} variant="dots" size="small" /> : null}
              </View>
              {st()!.pr !== null ? (
                <View
                  testID="git-pr"
                  role="link"
                  focusable
                  accessibilityLabel={`${t("git.pr.view")}: ${t("git.pr.number", { n: st()!.pr!.number })} ${t(PR_STATE_KEY[st()!.pr!.state])}`}
                  onPress={() => openPr(st()!.pr!.url)}
                  style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}
                >
                  <Text class="text-foreground" style={{ ...small, fontWeight: type.smallStrong.weight }}>
                    {t("git.pr.number", { n: st()!.pr!.number })}
                  </Text>
                  <Text testID="git-pr-state" class={st()!.pr!.state === "closed" ? "text-muted-foreground" : "text-accent"} style={small}>
                    {t(PR_STATE_KEY[st()!.pr!.state])}
                  </Text>
                  <Text class="text-muted-foreground" style={small}>
                    {t("git.pr.view")}
                  </Text>
                </View>
              ) : null}
              {st()!.pr_error !== null ? (
                <Text testID="git-pr-error" class="text-muted-foreground" style={small}>
                  {t("git.pr.unavailable", { reason: st()!.pr_error! })}
                </Text>
              ) : null}
              {st()!.changed > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <InlineInput
                      testID="git-message"
                      value={message}
                      placeholder={t("git.commit.field")}
                      accessibilityLabel={t("git.commit.field")}
                      disabled={off()}
                      onChange={(v) => message.set(v)}
                      onSubmit={commit}
                    />
                  </View>
                  <ActionKey testID="git-commit" variant="primary" label={t("git.commit")} disabled={off() || message().trim().length === 0 || !st()?.branch} onPress={commit} />
                </View>
              ) : null}
              {form() ? (
                <View testID="git-pr-form" style={{ gap: space(2) }}>
                  <InlineInput testID="git-pr-title" value={prTitle} placeholder={t("git.pr.title.field")} accessibilityLabel={t("git.pr.title.field")} disabled={off()} onChange={(v) => prTitle.set(v)} />
                  <InlineInput testID="git-pr-body" multiline minHeight={space(12)} maxHeight={space(30)} value={prBody} placeholder={t("git.pr.body.field")} accessibilityLabel={t("git.pr.body.field")} disabled={off()} onChange={(v) => prBody.set(v)} />
                  <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space(2) }}>
                    <ActionKey testID="git-pr-cancel" label={t("git.cancel")} disabled={busy() !== null} onPress={() => form.set(false)} />
                    <ActionKey testID="git-pr-submit" variant="primary" label={t("git.pr.submit")} disabled={off() || !canPr() || prTitle().trim().length === 0} onPress={() => void write({ kind: "pr", title: prTitle(), body: prBody(), branch: st()!.branch! })} />
                  </View>
                </View>
              ) : canPush() || canPr() ? (
                <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: space(2) }}>
                  {canPush() ? (
                    <Text testID="git-push-target" class="text-muted-foreground" style={{ ...small, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>
                      {st()!.upstream ?? `origin/${st()!.branch}`}
                    </Text>
                  ) : null}
                  {canPush() ? <ActionKey testID="git-push" icon="upload" label={t("git.push")} disabled={off()} onPress={() => void write({ kind: "push", branch: st()!.branch! })} /> : null}
                  {canPr() ? (
                    <ActionKey
                      testID="git-pr-create"
                      label={t("git.pr.create")}
                      disabled={off()}
                      onPress={() => {
                        prTitle.set(props.title());
                        prBody.set("");
                        form.set(true);
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
            </>
          )}
          {writeError() !== null ? (
            <Text testID="git-error" class="text-destructive" style={small}>
              {writeError()}
            </Text>
          ) : null}
          {readError() !== null ? (
            <Text testID="git-read-error" class="text-destructive" style={small}>
              {readError()}
            </Text>
          ) : null}
        </View>
      )}
    </>
  );
}
