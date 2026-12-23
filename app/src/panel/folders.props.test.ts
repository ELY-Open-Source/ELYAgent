import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { FileEntry } from "../protocol/FileEntry";
import { parentOf } from "./files";
import { createFolders } from "./folders";

const DIRS = ["a", "a/b", "a/b/c", "d", "d/e"];
const T = { machine: "m", session: "s" };
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("I60 property: through opening, folding, refreshing, folders coming and going, failures, late replies and lost connections, the tree shows only what was listed since its root, lists every open folder once back online, asks a failed one again only when opened, refreshed or reconnected, and shows a failure only for an open failed folder (B336, B337, B338, B343, B344, B345, B566, B568)", async () => {
  await forAll(500, async (rng, log) => {
    const alive = new Set(DIRS);
    let root = 0;
    const calls: { folder: string | null; root: number; seq: number; settle: (ok: boolean) => void }[] = [];
    let seq = 0;
    let rootAsked = 0;
    /** Folders whose latest listing failed, and those that may be asked for again. */
    const failed = new Set<string>();
    const unprompted: string[] = [];
    const tree = createFolders((_, folder) => {
      const mine = ++seq;
      if (folder === null) rootAsked = mine;
      else if (failed.has(folder)) unprompted.push(folder);
      return new Promise<FileEntry[]>((resolve, reject) => {
        const at = root;
        const list = [...alive].filter((d) => parentOf(d) === (folder ?? "")).map((path) => ({ path, dir: true, changed: false }));
        calls.push({ folder, root: at, seq: mine, settle: (ok) => (ok ? resolve(folder === null ? list : [...list, { path: `${folder}/at${at}`, dir: false, changed: false }]) : reject(new Error("denied"))) });
      });
    });
    let online = true;
    const rows = () => tree.rows().filter((r) => !r.pinned);
    const open = (d: string) => tree.expanded().has(d);
    const shown = (d: string): boolean => open(d) && (parentOf(d) === "" || shown(parentOf(d)));
    const answer = async (i: number, ok: boolean) => {
      const c = calls.splice(i, 1)[0];
      log.push(`${ok ? "list" : "fail"} ${c.folder ?? "root"}`);
      if (c.folder === null) {
        if (ok && c.seq === rootAsked) (root++, failed.clear());
      } else if (!ok && c.root === root && c.seq > dropped) failed.add(c.folder);
      c.settle(ok);
      await settle();
    };
    /** Requests up to here belong to a root asked for since. */
    let dropped = 0;
    const refresh = () => {
      dropped = seq + 1;
      void tree.load(T);
    };
    const check = () => {
      expect(unprompted).toEqual([]);
      for (const r of rows()) if (!r.dir) expect(r.label).toBe(`at${root}`);
      const error = tree.folderError();
      if (error) expect([error.folder, shown(error.folder), failed.has(error.folder)]).toEqual([error.folder, true, true]);
      for (const d of failed) if (open(d)) expect([d, shown(d)]).toEqual([d, true]);
    };
    refresh();
    await answer(0, true);
    for (let step = 0; step < 30; step++) {
      const op = rng.int(0, 7);
      if (op <= 2) {
        const dirs = rows().filter((r) => r.dir);
        if (!dirs.length) continue;
        const d = rng.pick(dirs).path;
        log.push(`${open(d) ? "fold" : "open"} ${d}`);
        if (!open(d)) failed.delete(d);
        tree.toggle(online ? T : null, d);
      } else if (op <= 4 && calls.length) await answer(rng.int(0, calls.length - 1), rng.int(0, 3) > 0);
      else if (op === 5 && online) {
        log.push("refresh");
        refresh();
      } else if (op === 6) {
        online = !online;
        log.push(online ? "online" : "offline");
        if (online) (failed.clear(), tree.reconnect(T));
      } else if (op === 7) {
        const d = rng.pick(DIRS);
        if (alive.has(d)) for (const x of DIRS) (x === d || x.startsWith(`${d}/`)) && alive.delete(x);
        else if (parentOf(d) === "" || alive.has(parentOf(d))) alive.add(d);
        log.push(`${alive.has(d) ? "make" : "remove"} ${d}`);
      }
      await settle();
      check();
    }
    if (!online) (log.push("online at last"), failed.clear(), tree.reconnect(T));
    log.push("refresh at last");
    refresh();
    for (let i = 0; i < 60 && calls.length; i++) await answer(0, true);
    check();
    for (const d of tree.expanded()) if (shown(d)) expect([d, alive.has(d), rows().some((r) => r.path === `${d}/at${root}`)]).toEqual([d, true, true]);
    expect([tree.loadingDirs().size, tree.folderError(), tree.loading()]).toEqual([0, null, false]);
  });
});

test("I60 property: folders opened offline are listed as the connection comes back, without a refresh, and those that failed are asked for again (B337)", async () => {
  await forAll(200, async (rng, log) => {
    let fail = true;
    const asked: string[] = [];
    const tree = createFolders(async (_, folder) => {
      if (folder !== null) asked.push(folder);
      if (folder === "a" && fail) throw new Error("denied");
      return DIRS.filter((d) => parentOf(d) === (folder ?? "")).map((path) => ({ path, dir: true, changed: false }));
    });
    await tree.load(T);
    if (rng.bool()) tree.toggle(T, "a");
    await settle();
    fail = false;
    const offline = ["a", "d"].filter((d) => !tree.expanded().has(d) && rng.bool());
    log.push(`offline ${offline}`);
    asked.length = 0;
    for (const d of offline) tree.toggle(null, d);
    await settle();
    expect(asked).toEqual([]);
    tree.reconnect(T);
    await settle();
    expect([...asked].sort()).toEqual([...tree.expanded()].sort());
    expect(tree.rows().filter((r) => r.depth === 1).map((r) => r.path)).toEqual(["a/b", "d/e"].filter((d) => tree.expanded().has(parentOf(d))));
  });
});
