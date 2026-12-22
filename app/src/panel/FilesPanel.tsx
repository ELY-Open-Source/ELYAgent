import { cleanup, computed, effect, platform, signal, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import type { FileEntry } from "../protocol/FileEntry";
import type { FileText } from "../protocol/FileText";
import { IconKey, rowFocus, rowHover } from "../settings/controls";
import { Icon, List, Spinner } from "../ui/kit";
import { tactile } from "../ui/motion";
import { dim, icon, radius, space, type } from "../ui/tokens";
import {
  buildVisibleTree,
  toFilesError,
  filesTargetKey,
  flattenDiffRows,
  mergeFolder,
  parentOf,
  parseUnifiedDiff,
  splitFileLines,
  type DiffRow,
  type FileLine,
  type FilesError,
  type FilesSubView,
  type FilesTarget,
  type TreeRow,
} from "./files";
import { FILE_ROW_PAD, FILES_GAP } from "./model";

export type FilesPanelProps = {
  /** Machine and session whose directory is browsed; null when no session is selected. */
  target: () => FilesTarget | null;
  online: () => boolean;
  /** One folder's entries (`null` the root, which also lists every changed file). */
  onTree: (target: FilesTarget, folder: string | null) => Promise<FileEntry[]>;
  onRead: (target: FilesTarget, path: string) => Promise<FileText>;
  onDiff: (target: FilesTarget) => Promise<FileText>;
};

/** A failed read in words, with its detail; a folder outside git is no failure and reads as plain gray text. */
export function ErrorNotice(props: { testID: string; error: () => FilesError }) {
  const plain = () => props.error().key === "files.error.no_git";
  return (
    <View testID={props.testID} selectable style={{ gap: space(1), paddingVertical: space(2) }}>
      <Text
        class={plain() ? "text-muted-foreground" : "text-destructive"}
        style={{ fontSize: type.small.size, fontWeight: plain() ? type.small.weight : type.smallStrong.weight, lineHeight: type.small.line }}
      >
        {t(props.error().key)}
      </Text>
      {props.error().raw !== null ? (
        <Text
          testID={`${props.testID}-detail`}
          class="text-muted-foreground"
          style={{ fontSize: type.small.size, lineHeight: type.small.line }}
        >
          {props.error().raw}
        </Text>
      ) : null}
    </View>
  );
}

function TreeRowView(props: {
  row: () => TreeRow;
  loading: () => boolean;
  online: () => boolean;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
}) {
  const disabled = () => !props.row().dir && !props.online();
  return (
    <View
      testID={`files-row-${props.row().key}`}
      role="button"
      focusable={!disabled()}
      accessibilityLabel={props.row().path}
      accessibilityState={{ expanded: props.row().dir ? props.row().expanded : undefined, disabled: disabled() }}
      hoverStyle={disabled() ? undefined : { backgroundColor: rowHover() }}
      activeStyle={disabled() ? undefined : { opacity: 0.78 }}
      focusVisibleStyle={disabled() ? undefined : { backgroundColor: rowFocus() }}
      onPress={() => {
        const item = props.row();
        if (item.dir) {
          props.onToggleDir(item.path);
        } else if (props.online()) {
          props.onOpenFile(item.path);
        }
      }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space(2),
        paddingLeft: space(4) * props.row().depth,
        paddingVertical: FILE_ROW_PAD,
        borderRadius: radius.control,
        opacity: disabled() ? dim : 1,
        ...tactile("background-color, opacity"),
      }}
    >
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
        {props.loading() ? (
          <Spinner testID={`files-row-loading-${props.row().key}`} label={t("files.loading")} size="small" />
        ) : (
          <Icon
            glyph={props.row().dir ? (props.row().expanded ? "chevronDown" : "folder") : "file"}
            variant={props.row().changed ? "accent" : "muted"}
            size="small"
            label={null}
          />
        )}
      </View>
      <Text
        class={props.row().hidden ? "text-muted-foreground" : "text-foreground"}
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: type.small.size,
          fontWeight: props.row().changed ? type.smallStrong.weight : type.small.weight,
          lineHeight: type.small.line,
          numberOfLines: 1,
        }}
      >
        {props.row().label}
      </Text>
      {props.row().changed ? (
        <View
          testID={`files-changed-${props.row().key}`}
          class="bg-accent"
          style={{ width: 4, height: 4, borderRadius: 2 }}
        />
      ) : null}
    </View>
  );
}

export function DiffRowView(props: { row: () => DiffRow }) {
  return (
    <View>
      {(() => {
        const item = props.row();
        if (item.kind === "file") {
          return (
            <View
              testID={`files-diff-file-${item.path}`}
              style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingTop: platform.desktop ? space(2) : space(3), paddingBottom: space(1) }}
            >
              <Text
                class="font-mono text-foreground"
                style={{ flex: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 1 }}
              >
                {item.path}
              </Text>
              {item.added > 0 ? (
                <Text class="text-accent" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                  {t("files.diff.added").replace("{n}", String(item.added))}
                </Text>
              ) : null}
              {item.removed > 0 ? (
                <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                  {t("files.diff.removed").replace("{n}", String(item.removed))}
                </Text>
              ) : null}
            </View>
          );
        }
        if (item.kind === "note") {
          return (
            <Text
              testID={`files-diff-note-${item.key}`}
              class="text-muted-foreground"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, paddingVertical: space(1) }}
            >
              {item.text}
            </Text>
          );
        }
        const sign = item.line.sign;
        const body = item.line.crlf ? `${item.line.text}␍` : item.line.text;
        const muted = sign === "-" || sign === "@" || sign === "\\";
        const marker = sign === "-" ? "−" : sign === "@" || sign === "\\" ? "" : sign;
        return (
          <View
            testID={`files-diff-line-${item.key}`}
            selectable
            class={sign === "-" ? "bg-muted" : undefined}
            style={{ flexDirection: "row", alignItems: "stretch", gap: space(2) }}
          >
            <View class={sign === "+" ? "bg-accent" : undefined} style={{ width: space(1) }} />
            {marker.length > 0 ? (
              <Text class="font-mono text-muted-foreground" style={{ width: space(4), fontSize: type.small.size, lineHeight: type.small.line }}>
                {marker}
              </Text>
            ) : null}
            <Text
              class={muted ? "font-mono text-muted-foreground" : "font-mono text-foreground"}
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: type.small.size,
                lineHeight: type.small.line,
                textDecorationLine: sign === "-" ? "line-through" : undefined,
              }}
            >
              {body}
            </Text>
          </View>
        );
      })()}
    </View>
  );
}

/** Files mode inside the panel: read-only directory tree (changed files first), file viewer, and unified git diff. */
export function FilesPanel(props: FilesPanelProps) {
  const subView = signal<FilesSubView>("tree");
  const entries = signal<FileEntry[]>([]);
  const expanded = signal<Set<string>>(new Set());
  const treeLoaded = signal(false);
  const treeLoading = signal(false);
  const treeError = signal<FilesError | null>(null);
  const loadedDirs = new Set<string>();
  const failedDirs = new Set<string>();
  const loadingDirs = signal<ReadonlySet<string>>(new Set());
  const folderError = signal<{ folder: string; error: FilesError } | null>(null);

  const openPath = signal<string | null>(null);
  const fileLines = signal<FileLine[]>([]);
  const fileLoading = signal(false);
  const fileError = signal<FilesError | null>(null);

  const diffRows = signal<DiffRow[]>([]);
  const diffLoaded = signal(false);
  const diffLoading = signal(false);
  const diffError = signal<FilesError | null>(null);

  let activeKey = "";
  let wasOnline = false;
  let treeReq = 0;
  let readReq = 0;
  let diffReq = 0;

  cleanup(() => {
    treeReq++;
    readReq++;
    diffReq++;
  });

  const visibleTree = computed(() => buildVisibleTree(entries(), expanded()));

  const setLoading = (folder: string, on: boolean) => {
    const next = new Set(loadingDirs());
    if (on) next.add(folder);
    else next.delete(folder);
    loadingDirs.set(next);
  };

  // Lists every expanded folder that is listed but not loaded; drops expanded folders their loaded parent no longer has.
  const loadExpanded = (target: FilesTarget) => {
    const dirs = new Set(entries().filter((e) => e.dir).map((e) => e.path));
    const kept = new Set<string>();
    const dropped = new Set<string>();
    for (const folder of [...expanded()].sort((a, b) => a.length - b.length)) {
      const parent = parentOf(folder);
      if (dropped.has(parent) || (!dirs.has(folder) && (parent === "" || loadedDirs.has(parent)))) {
        dropped.add(folder);
        continue;
      }
      kept.add(folder);
      if (dirs.has(folder) && !loadedDirs.has(folder) && !failedDirs.has(folder)) void loadFolder(target, folder);
    }
    if (dropped.size > 0) expanded.set(kept);
  };

  /** The folder's row is on screen: it and every folder above it are expanded. */
  const shown = (folder: string) => {
    const parts = folder.split("/");
    return parts.every((_, i) => expanded().has(parts.slice(0, i + 1).join("/")));
  };

  const loadFolder = async (target: FilesTarget, folder: string) => {
    const key = filesTargetKey(target);
    const req = treeReq;
    if (loadingDirs().has(folder)) return;
    setLoading(folder, true);
    if (folderError()?.folder === folder) folderError.set(null);
    try {
      const list = await props.onTree(target, folder);
      if (req !== treeReq || activeKey !== key) return;
      entries.set(mergeFolder(entries(), folder, list));
      loadedDirs.add(folder);
      loadExpanded(target);
    } catch (err) {
      console.error(`files: listing ${folder} failed for ${key}: ${err}`);
      if (req !== treeReq || activeKey !== key) return;
      failedDirs.add(folder);
      if (shown(folder)) folderError.set({ folder, error: toFilesError(err, "tree") });
      else if (expanded().has(folder)) {
        const next = new Set(expanded());
        next.delete(folder);
        expanded.set(next);
      }
    } finally {
      if (req === treeReq && activeKey === key) setLoading(folder, false);
    }
  };

  const loadTree = async (target: FilesTarget) => {
    const key = filesTargetKey(target);
    const req = ++treeReq;
    treeLoading.set(true);
    treeError.set(null);
    folderError.set(null);
    try {
      const list = await props.onTree(target, null);
      if (req !== treeReq || activeKey !== key) return;
      treeReq++; // folder listings begun against the old root are dropped and listed again
      loadedDirs.clear();
      failedDirs.clear();
      loadingDirs.set(new Set());
      folderError.set(null);
      entries.set(list);
      treeLoaded.set(true);
      treeLoading.set(false);
      loadExpanded(target);
    } catch (err) {
      console.error(`files: tree failed for ${key}: ${err}`);
      if (req !== treeReq || activeKey !== key) return;
      treeError.set(toFilesError(err, "tree"));
      treeLoading.set(false);
    }
  };

  const loadDiff = async (target: FilesTarget) => {
    const key = filesTargetKey(target);
    const req = ++diffReq;
    diffLoading.set(true);
    diffError.set(null);
    try {
      const res = await props.onDiff(target);
      if (req !== diffReq || activeKey !== key) return;
      diffRows.set(flattenDiffRows(parseUnifiedDiff(res.text)));
      diffLoaded.set(true);
      diffLoading.set(false);
    } catch (err) {
      console.error(`files: diff failed for ${key}: ${err}`);
      if (req !== diffReq || activeKey !== key) return;
      diffError.set(toFilesError(err, "diff"));
      diffLoading.set(false);
    }
  };

  const openFile = async (path: string) => {
    const target = props.target();
    if (!target || !props.online()) return;
    const key = filesTargetKey(target);
    const req = ++readReq;
    openPath.set(path);
    fileLines.set([]);
    fileError.set(null);
    fileLoading.set(true);
    try {
      const res = await props.onRead(target, path);
      if (req !== readReq || activeKey !== key) return;
      fileLines.set(splitFileLines(res.text));
      fileLoading.set(false);
    } catch (err) {
      console.error(`files: read failed for ${key} (${path}): ${err}`);
      if (req !== readReq || activeKey !== key) return;
      fileError.set(toFilesError(err, "read"));
      fileLoading.set(false);
    }
  };

  const closeFile = () => {
    readReq++;
    openPath.set(null);
    fileLines.set([]);
    fileError.set(null);
    fileLoading.set(false);
  };

  const toggleDir = (path: string) => {
    const next = new Set(expanded());
    if (next.has(path)) {
      next.delete(path);
      for (const dir of failedDirs) if (dir.startsWith(`${path}/`)) next.delete(dir);
      const failed = folderError()?.folder;
      if (failed === path || failed?.startsWith(`${path}/`)) folderError.set(null);
    } else {
      next.add(path);
      failedDirs.delete(path);
      const target = props.target();
      if (target && props.online() && !loadedDirs.has(path)) void loadFolder(target, path);
    }
    expanded.set(next);
  };

  const refresh = () => {
    const target = props.target();
    if (!target || !props.online()) return;
    const opened = openPath();
    if (opened !== null) {
      void openFile(opened);
      return;
    }
    if (subView() === "tree") {
      void loadTree(target);
    } else {
      void loadDiff(target);
    }
  };

  // Reset per-session state on session switch; auto-load only unattempted views so errors never trigger reconnect loops.
  effect(() => {
    const target = props.target();
    const key = filesTargetKey(target);
    const isOnline = props.online();
    const view = subView();
    const back = isOnline && !wasOnline;
    wasOnline = isOnline;

    if (key !== activeKey) {
      activeKey = key;
      treeReq++;
      readReq++;
      diffReq++;
      entries.set([]);
      expanded.set(new Set());
      treeLoaded.set(false);
      treeLoading.set(false);
      treeError.set(null);
      loadedDirs.clear();
      failedDirs.clear();
      loadingDirs.set(new Set());
      folderError.set(null);
      openPath.set(null);
      fileLines.set([]);
      fileLoading.set(false);
      fileError.set(null);
      diffRows.set([]);
      diffLoaded.set(false);
      diffLoading.set(false);
      diffError.set(null);
    }

    if (target && back && treeLoaded()) {
      failedDirs.clear();
      untracked(() => loadExpanded(target));
    }
    if (!target || !isOnline || openPath() !== null) return;
    if (view === "tree" && !treeLoaded() && !treeLoading() && treeError() === null) {
      void loadTree(target);
    } else if (view === "diff" && !diffLoaded() && !diffLoading() && diffError() === null) {
      void loadDiff(target);
    }
  });

  const renderFileLine = (line: () => FileLine) => (
    <View testID={`files-line-${line().number}`} selectable style={{ flexDirection: "row", gap: platform.desktop ? space(2) : space(3) }}>
      <Text
        class="font-mono text-muted-foreground"
        style={{ width: space(10), textAlign: "right", fontSize: type.small.size, lineHeight: type.small.line }}
      >
        {String(line().number)}
      </Text>
      <Text
        class="font-mono text-foreground"
        style={{ flex: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line }}
      >
        {line().text}
      </Text>
    </View>
  );

  return (
    <View testID="files-panel" class="flex-1" style={{ minHeight: 0, gap: FILES_GAP }}>
      {openPath() !== null ? (
        <View testID="files-viewer-bar" style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          <IconKey testID="files-back" glyph="previous" label={t("files.back")} onPress={closeFile} />
          <Text
            testID="files-viewer-path"
            class="text-foreground"
            style={{ flex: 1, minWidth: 0, fontSize: type.small.size, fontWeight: type.smallStrong.weight, lineHeight: type.small.line, numberOfLines: 1 }}
          >
            {openPath()!}
          </Text>
          <IconKey
            testID="files-refresh"
            glyph="loop"
            label={t("files.refresh")}
            disabled={!props.online()}
            onPress={refresh}
          />
        </View>
      ) : (
        <View testID="files-subbar" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
          <View style={{ flexDirection: "row", gap: platform.desktop ? space(3) : space(4) }}>
            {(["tree", "diff"] as const).map((view) => {
              const active = () => subView() === view;
              return (
                <View
                  testID={`files-sub-${view}`}
                  role="tab"
                  focusable
                  accessibilityLabel={t(view === "tree" ? "files.view.tree" : "files.view.diff")}
                  accessibilityState={{ selected: active() }}
                  hoverStyle={active() ? undefined : { opacity: 0.85 }}
                  activeStyle={{ opacity: 0.72 }}
                  focusVisibleStyle={{ backgroundColor: rowFocus() }}
                  onPress={() => subView.set(view)}
                  style={{ gap: space(1), borderRadius: radius.key, ...tactile("background-color, opacity") }}
                >
                  <Text
                    class={active() ? "text-foreground" : "text-muted-foreground"}
                    style={{
                      fontSize: type.small.size,
                      fontWeight: active() ? type.smallStrong.weight : type.small.weight,
                      lineHeight: type.small.line,
                    }}
                  >
                    {t(view === "tree" ? "files.view.tree" : "files.view.diff")}
                  </Text>
                  <View class={active() ? "bg-accent" : undefined} style={{ height: 2 }} />
                </View>
              );
            })}
          </View>
          <IconKey
            testID="files-refresh"
            glyph="loop"
            label={t("files.refresh")}
            disabled={!props.online()}
            onPress={refresh}
          />
        </View>
      )}

      {openPath() !== null ? (
        fileLoading() ? (
          <View testID="files-loading" class="flex-1" style={{ alignItems: "center", justifyContent: "center" }}>
            <Spinner label={t("files.loading")} variant="dots" size="small" />
          </View>
        ) : fileError() !== null ? (
          <ErrorNotice testID="files-read-error" error={() => fileError()!} />
        ) : (
          <List
            testID="files-content"
            class="flex-1"
            each={fileLines()}
            keyExtractor={(l) => String(l.number)}
            contentStyle={{ gap: 0 }}
          >
            {(line) => renderFileLine(line)}
          </List>
        )
      ) : subView() === "tree" ? (
        treeLoading() && !treeLoaded() ? (
          <View testID="files-loading" class="flex-1" style={{ alignItems: "center", justifyContent: "center" }}>
            <Spinner label={t("files.loading")} variant="dots" size="small" />
          </View>
        ) : treeError() !== null ? (
          <ErrorNotice testID="files-tree-error" error={() => treeError()!} />
        ) : visibleTree().length === 0 ? (
          <View testID="files-empty" class="flex-1" style={{ justifyContent: "center" }}>
            <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
              {t("files.empty")}
            </Text>
          </View>
        ) : (
          <View class="flex-1" style={{ minHeight: 0 }}>
            {folderError() !== null ? <ErrorNotice testID="files-folder-error" error={() => folderError()!.error} /> : null}
            <List
              testID="files-tree"
              class="flex-1"
              each={visibleTree()}
              keyExtractor={(r) => r.key}
              contentStyle={{ gap: space(1) }}
            >
              {(row) => (
                <TreeRowView
                  row={row}
                  loading={() => !row().pinned && loadingDirs().has(row().path)}
                  online={props.online}
                  onToggleDir={toggleDir}
                  onOpenFile={(path) => void openFile(path)}
                />
              )}
            </List>
          </View>
        )
      ) : diffLoading() && !diffLoaded() ? (
        <View testID="files-loading" class="flex-1" style={{ alignItems: "center", justifyContent: "center" }}>
          <Spinner label={t("files.loading")} variant="dots" size="small" />
        </View>
      ) : diffError() !== null ? (
        <ErrorNotice testID="files-diff-error" error={() => diffError()!} />
      ) : diffRows().length === 0 ? (
        <View testID="files-diff-empty" class="flex-1" style={{ justifyContent: "center" }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
            {t("files.diff.empty")}
          </Text>
        </View>
      ) : (
        <List
          testID="files-diff-list"
          class="flex-1"
          each={diffRows()}
          keyExtractor={(r) => r.key}
          contentStyle={{ gap: space(1) }}
        >
          {(row) => <DiffRowView row={row} />}
        </List>
      )}
    </View>
  );
}
