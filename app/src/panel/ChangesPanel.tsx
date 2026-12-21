import { cleanup, effect, Scroll, signal, Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { FileText } from "../protocol/FileText";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { IconKey } from "../settings/controls";
import { List, Spinner } from "../ui/kit";
import { row, space, type } from "../ui/tokens";
import { failureText, flattenDiffRows, filesTargetKey, parseUnifiedDiff, toFilesError, type DiffRow, type FilesError, type FilesTarget } from "./files";
import { DiffRowView, ErrorNotice } from "./FilesPanel";
import { FILES_GAP } from "./model";

export type ChangesPanelProps = {
  target: () => FilesTarget | null;
  /** The main thread's latest turn number; null before the first turn or in threads written before checkpoints. */
  turn: () => number | null;
  running: () => boolean;
  online: () => boolean;
  onDiff: (target: FilesTarget, turn: number) => Promise<FileText>;
  /** Earlier pages of the main thread are still unread. */
  more: () => boolean;
  /** Reads the page before the loaded events, for a turn started before them. */
  onOlder: () => void;
  /** The git area under the changes, given at most half the panel's height and scrolled within it. */
  git?: JSX.Element;
};

/** The number of the last turn among loaded events: a user message's, or a running status's when a turn restarted without one. */
export function latestTurn(events: readonly ThreadEvent[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if ((e.type === "user" || e.type === "status") && e.turn != null) return e.turn;
  }
  return null;
}

const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** The latest turn's file changes against its checkpoint, read again when the turn changes, when it ends and on Refresh. */
export function ChangesPanel(props: ChangesPanelProps) {
  const rows = signal<DiffRow[] | null>(null);
  const height = signal(0);
  const error = signal<FilesError | null>(null);
  const loading = signal(false);
  /** The session and turn shown, and the read last started for them with the turn's running state; going offline clears it, so a reconnect reads again. */
  let shown = "";
  let readFor = "";
  let req = 0;
  cleanup(() => req++);

  const load = async (target: FilesTarget, turn: number, at: string) => {
    const id = ++req;
    readFor = at;
    loading.set(true);
    error.set(null);
    try {
      const res = await props.onDiff(target, turn);
      if (id !== req) return;
      rows.set(flattenDiffRows(parseUnifiedDiff(res.text)));
    } catch (err) {
      console.error(`changes: diff of turn ${turn} failed for ${filesTargetKey(target)}: ${err}`);
      if (id !== req) return;
      const text = failureText(err);
      const shownError = toFilesError(err, "diff");
      error.set(shownError.key === "files.error.no_git" ? shownError : { ...shownError, raw: text.length > 0 ? text : null });
    } finally {
      if (id === req) loading.set(false);
    }
  };

  effect(() => {
    const target = props.target();
    const turn = props.turn();
    const key = `${filesTargetKey(target)}:${turn}`;
    const at = `${key}:${props.running()}`;
    if (key !== shown) {
      shown = key;
      readFor = "";
      req++;
      rows.set(null);
      error.set(null);
      loading.set(false);
    }
    if (!props.online()) {
      readFor = "";
      return;
    }
    if (at === readFor || !target || turn === null) return;
    void load(target, turn, at);
  });

  effect(() => {
    if (props.turn() === null && props.more() && props.online()) props.onOlder();
  });

  const refresh = () => {
    const target = props.target();
    const turn = props.turn();
    if (target && turn !== null && props.online()) void load(target, turn, readFor);
  };

  return (
    <View testID="changes-panel" class="flex-1" style={{ minHeight: 0, gap: space(2) }} onLayout={(e) => height.set(e.bounds.size.height)}>
      <View class="flex-1" style={{ minHeight: 0, gap: FILES_GAP }}>
        {props.turn() === null && props.more() ? (
          <View testID="changes-loading" class="flex-1" style={{ alignItems: "center", justifyContent: "center" }}>
            <Spinner label={t("files.loading")} variant="dots" size="small" />
          </View>
        ) : props.turn() === null ? (
          <View testID="changes-none" class="flex-1" style={{ justifyContent: "center" }}>
            <Text class="text-muted-foreground" style={small}>
              {t("changes.none")}
            </Text>
          </View>
        ) : (
          <>
            <View testID="changes-bar" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
              <Text testID="changes-turn" class="text-foreground" style={{ ...small, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}>
                {t("changes.turn", { n: props.turn()! })}
              </Text>
              <IconKey testID="changes-refresh" glyph="loop" label={t("files.refresh")} disabled={!props.online() || loading()} onPress={refresh} />
            </View>
            {loading() && rows() === null ? (
              <View testID="changes-loading" class="flex-1" style={{ alignItems: "center", justifyContent: "center" }}>
                <Spinner label={t("files.loading")} variant="dots" size="small" />
              </View>
            ) : error() !== null ? (
              <ErrorNotice testID="changes-error" error={() => error()!} />
            ) : rows() !== null && rows()!.length === 0 ? (
              <View testID="changes-empty" class="flex-1" style={{ justifyContent: "center" }}>
                <Text class="text-muted-foreground" style={small}>
                  {t("changes.empty")}
                </Text>
              </View>
            ) : (
              <List testID="changes-list" class="flex-1" each={rows() ?? []} keyExtractor={(r) => r.key} contentStyle={{ gap: space(1) }}>
                {(row) => <DiffRowView row={row} />}
              </List>
            )}
          </>
        )}
      </View>
      {props.git ? (
        <Scroll testID="git-scroll" style={{ flexGrow: 0, flexShrink: 0, maxHeight: Math.max(row.control * 2, height() / 2) }}>
          {props.git}
        </Scroll>
      ) : null}
    </View>
  );
}
