import { computed, signal } from "nsh";
import type { FileEntry } from "../protocol/FileEntry";
import { buildVisibleTree, filesTargetKey, mergeFolder, parentOf, toFilesError, type FilesError, type FilesTarget } from "./files";

/** The Files tree of one session: its root and the expanded folders, each listed when first opened; `onTree` lists a folder, `null` the root. */
export function createFolders(onTree: (target: FilesTarget, folder: string | null) => Promise<FileEntry[]>) {
  const entries = signal<FileEntry[]>([]);
  const expanded = signal<ReadonlySet<string>>(new Set());
  const loaded = signal(false);
  const loading = signal(false);
  const error = signal<FilesError | null>(null);
  const loadedDirs = new Set<string>();
  const failedDirs = new Set<string>();
  const loadingDirs = signal<ReadonlySet<string>>(new Set());
  const folderError = signal<{ folder: string; error: FilesError } | null>(null);
  /** Moves with each root listing asked for or applied and each reset: replies begun before are dropped. */
  let req = 0;

  const setLoading = (folder: string, on: boolean) => {
    const next = new Set(loadingDirs());
    if (on) next.add(folder);
    else next.delete(folder);
    loadingDirs.set(next);
  };

  const forgetFolders = () => {
    loadedDirs.clear();
    failedDirs.clear();
    loadingDirs.set(new Set());
    folderError.set(null);
  };

  /** Lists every expanded folder that is listed but not loaded; drops expanded folders their loaded parent no longer has. */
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
    const mine = req;
    if (loadingDirs().has(folder)) return;
    setLoading(folder, true);
    if (folderError()?.folder === folder) folderError.set(null);
    try {
      const list = await onTree(target, folder);
      if (mine !== req) return;
      entries.set(mergeFolder(entries(), folder, list));
      loadedDirs.add(folder);
      loadExpanded(target);
    } catch (err) {
      console.error(`files: listing ${folder} failed for ${filesTargetKey(target)}: ${err}`);
      if (mine !== req) return;
      failedDirs.add(folder);
      if (shown(folder)) folderError.set({ folder, error: toFilesError(err, "tree") });
      else if (expanded().has(folder)) {
        const next = new Set(expanded());
        next.delete(folder);
        expanded.set(next);
      }
    } finally {
      if (mine === req) setLoading(folder, false);
    }
  };

  /** Lists the root again, then every expanded folder. */
  const load = async (target: FilesTarget) => {
    const mine = ++req;
    loading.set(true);
    error.set(null);
    folderError.set(null);
    try {
      const list = await onTree(target, null);
      if (mine !== req) return;
      req++; // folder listings begun against the old root are dropped and listed again
      forgetFolders();
      entries.set(list);
      loaded.set(true);
      loading.set(false);
      loadExpanded(target);
    } catch (err) {
      console.error(`files: tree failed for ${filesTargetKey(target)}: ${err}`);
      if (mine !== req) return;
      error.set(toFilesError(err, "tree"));
      loading.set(false);
    }
  };

  /** Folds or opens a folder; `target` is null while offline, when an opened folder waits for `reconnect`. */
  const toggle = (target: FilesTarget | null, path: string) => {
    const next = new Set(expanded());
    if (next.delete(path)) {
      for (const dir of failedDirs) if (dir.startsWith(`${path}/`)) next.delete(dir);
      const failed = folderError()?.folder;
      if (failed === path || failed?.startsWith(`${path}/`)) folderError.set(null);
    } else {
      next.add(path);
      failedDirs.delete(path);
      if (target && !loadedDirs.has(path)) void loadFolder(target, path);
    }
    expanded.set(next);
  };

  /** Lists what was opened offline or failed before the connection came back. */
  const reconnect = (target: FilesTarget) => {
    failedDirs.clear();
    loadExpanded(target);
  };

  /** Starts over for another session. */
  const reset = () => {
    req++;
    entries.set([]);
    expanded.set(new Set());
    loaded.set(false);
    loading.set(false);
    error.set(null);
    forgetFolders();
  };

  return { rows: computed(() => buildVisibleTree(entries(), expanded())), expanded, loaded, loading, error, loadingDirs, folderError, load, toggle, reconnect, reset, dispose: () => void req++ };
}
