import { computed, signal } from "nsh";
import type { FileEntry } from "../protocol/FileEntry";
import { buildVisibleTree, filesTargetKey, mergeFolder, parentOf, toFilesError, type FilesError, type FilesTarget } from "./files";

const sameEntries = (a: readonly FileEntry[], b: readonly FileEntry[]) => a.length === b.length && a.every((e, i) => e.path === b[i].path && e.dir === b[i].dir && e.changed === b[i].changed);

/** The Files tree of one session: its root and the expanded folders, each listed when first opened; `onTree` lists a folder, `null` the root. */
export function createFolders(onTree: (target: FilesTarget, folder: string | null) => Promise<FileEntry[]>) {
  const entries = signal<FileEntry[]>([]);
  const expanded = signal<ReadonlySet<string>>(new Set());
  const loaded = signal(false);
  const loading = signal(false);
  const error = signal<FilesError | null>(null);
  /** The root's last listing: one that says the same again gives the same array, so its rows are not sorted again. */
  let root: FileEntry[] = [];
  /** Each folder listed since the root, with the folders in it. */
  const loadedDirs = new Map<string, ReadonlySet<string>>();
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

  const knownDirs = () => new Set(entries().filter((e) => e.dir).map((e) => e.path));

  /** Folds the expanded folders no longer there, those under them too, and clears the failure of one. */
  const dropGone = () => {
    const dirs = knownDirs();
    /** The folder or one above it is not where a listing says what is there; one kept only for a changed file under it may be ignored instead, so its own listing must have failed too. */
    const gone = (folder: string): boolean => {
      const parent = parentOf(folder);
      const missing = parent === "" ? !dirs.has(folder) : loadedDirs.get(parent)?.has(folder) === false && (!dirs.has(folder) || failedDirs.has(folder));
      return missing || (parent !== "" && gone(parent));
    };
    const kept = new Set([...expanded()].filter((folder) => !gone(folder)));
    if (kept.size === expanded().size) return;
    expanded.set(kept);
    const failed = folderError()?.folder;
    if (failed !== undefined && !kept.has(failed)) folderError.set(null);
  };

  /** Lists every expanded folder that is there but not loaded. */
  const loadExpanded = (target: FilesTarget) => {
    dropGone();
    const dirs = knownDirs();
    for (const folder of expanded()) if (dirs.has(folder) && !loadedDirs.has(folder) && !failedDirs.has(folder)) void loadFolder(target, folder);
  };

  /** The folder's row is on screen: it and every folder above it are expanded. */
  const shown = (folder: string) => {
    const parts = folder.split("/");
    return parts.every((_, i) => expanded().has(parts.slice(0, i + 1).join("/")));
  };

  /** Lists a folder; one the user `opened` shows its failure even when it is gone. */
  const loadFolder = async (target: FilesTarget, folder: string, opened = false) => {
    const mine = req;
    if (loadingDirs().has(folder)) return;
    setLoading(folder, true);
    if (folderError()?.folder === folder) folderError.set(null);
    try {
      const list = await onTree(target, folder);
      if (mine !== req) return;
      entries.set(mergeFolder(entries(), folder, list));
      loadedDirs.set(folder, new Set(list.filter((e) => e.dir).map((e) => e.path)));
      loadExpanded(target);
    } catch (err) {
      console.error(`files: listing ${folder} failed for ${filesTargetKey(target)}: ${err}`);
      if (mine !== req) return;
      failedDirs.add(folder);
      if (!opened) dropGone();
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
    const mine = ++req; // the folder listings on their way are dropped, so none is waited for
    loadingDirs.set(new Set());
    loading.set(true);
    error.set(null);
    folderError.set(null);
    try {
      const list = await onTree(target, null);
      if (mine !== req) return;
      req++; // folder listings begun against the old root are dropped and listed again
      forgetFolders();
      if (!sameEntries(root, list)) root = list;
      entries.set(root);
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
      if (target && !loadedDirs.has(path)) void loadFolder(target, path, true);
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
    root = [];
    expanded.set(new Set());
    loaded.set(false);
    loading.set(false);
    error.set(null);
    forgetFolders();
  };

  return { rows: computed(() => buildVisibleTree(entries(), expanded())), expanded, loaded, loading, error, loadingDirs, folderError, load, toggle, reconnect, reset, dispose: () => void req++ };
}
