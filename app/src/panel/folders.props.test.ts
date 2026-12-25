import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { FileEntry } from "../protocol/FileEntry";
import { parentOf } from "./files";
import { createFolders } from "./folders";

const DIRS = ["a", "a/b", "a/b/c", "d", "d/e"];
const T = { machine: "m", session: "s" };
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("I60 property: through opening, folding, refreshing, folders coming and going, failures, late replies and lost connections, the tree shows only what was listed since its root, lists every open folder once back online, asks a failed one again only when opened, refreshed or reconnected, and shows a failure only for an open failed folder (B336, B337, B338, B343, B344, B345, B566, B568)", async () => {
  const seen = tally("a folder opened", "a folder folded with one open under it", "refreshed with a folder on its way", "a refresh overtaken by another", "a root that cannot be listed", "a folder's listing fails in view", "a folder's listing fails out of view", "a failed one opened again", "a late reply from before a refresh", "an open folder removed", "a removed folder made again", "opened offline", "back online with one failed");
  await forAll(500, async (rng, log) => {
    const alive = new Set(DIRS);
    let root = 0;
    const calls: { folder: string | null; root: number; seq: number; top: ReadonlySet<string>; settle: (ok: boolean) => void }[] = [];
    /** The root's folders as the last listing that landed had them. */
    let listed: ReadonlySet<string> = new Set();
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
        calls.push({ folder, root: at, seq: mine, top: new Set(list.map((e) => e.path)), settle: (ok) => (ok ? resolve(folder === null ? list : [...list, { path: `${folder}/at${at}`, dir: false, changed: false }]) : reject(new Error("denied"))) });
      });
    });
    let online = true;
    const rows = () => tree.rows().filter((r) => !r.pinned);
    const open = (d: string) => tree.expanded().has(d);
    const topRows = () => rows().flatMap((r) => (r.dir && !r.path.includes("/") ? [r.path] : []));
    /** Folders of the root whose row a listing took away. */
    const goneTops = new Set<string>();
    const shown = (d: string): boolean => open(d) && (parentOf(d) === "" || shown(parentOf(d)));
    const answer = async (i: number, ok: boolean) => {
      const c = calls.splice(i, 1)[0];
      log.push(`${ok ? "list" : "fail"} ${c.folder ?? "root"}`);
      const [opened, failure, wrong, tops] = [tree.expanded(), tree.folderError()?.folder, tree.error(), topRows()];
      if (c.folder === null) {
        if (ok && c.seq === rootAsked) (root++, failed.clear(), (listed = c.top));
      } else if (!ok && c.root === root && c.seq > dropped) failed.add(c.folder);
      c.settle(ok);
      await settle();
      check();
      const now = topRows();
      if (c.folder === null) {
        seen.saw("a refresh overtaken by another", c.seq < rootAsked);
        seen.saw("a root that cannot be listed", !wrong && tree.error());
        seen.saw("an open folder removed", [...opened].some((d) => !open(d)));
        seen.saw("a removed folder made again", now.some((d) => goneTops.has(d)));
        for (const d of tops) if (!now.includes(d)) goneTops.add(d);
        for (const d of now) goneTops.delete(d);
      } else {
        seen.saw("a late reply from before a refresh", c.seq < rootAsked);
        seen.saw("a folder's listing fails in view", failure !== c.folder && tree.folderError()?.folder === c.folder);
        seen.saw("a folder's listing fails out of view", !ok && opened.has(c.folder) && !open(c.folder));
      }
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
      if (!tree.loading()) for (const d of tree.expanded()) expect([d, listed.has(d.split("/")[0])]).toEqual([d, true]);
    };
    refresh();
    await answer(0, true);
    for (let step = 0; step < 30; step++) {
      const op = rng.int(0, 7);
      /** Counts what the step came to, once the tree is checked. */
      let count = () => {};
      const [asks, refused] = [seq, new Set(failed)];
      const askedAgain = () => calls.some((c) => c.seq > asks && c.folder !== null && refused.has(c.folder));
      if (op <= 2) {
        const dirs = rows().filter((r) => r.dir);
        if (!dirs.length) continue;
        const d = rng.pick(dirs).path;
        log.push(`${open(d) ? "fold" : "open"} ${d}`);
        const was = open(d);
        count = () => {
          const listed = tree.loadingDirs().has(d) || rows().some((r) => r.path.startsWith(`${d}/at`));
          seen.saw("a folder opened", !was && open(d) && listed);
          seen.saw("opened offline", !was && open(d) && !listed);
          seen.saw("a failed one opened again", !was && open(d) && askedAgain());
          seen.saw("a folder folded with one open under it", was && !open(d) && [...tree.expanded()].some((x) => x.startsWith(`${d}/`)));
        };
        if (!open(d)) failed.delete(d);
        tree.toggle(online ? T : null, d);
      } else if (op <= 4 && calls.length) await answer(rng.int(0, calls.length - 1), rng.int(0, 3) > 0);
      else if (op === 5 && online) {
        log.push("refresh");
        const out = tree.loadingDirs().size;
        refresh();
        count = () => seen.saw("refreshed with a folder on its way", out && tree.loading());
      } else if (op === 6) {
        online = !online;
        log.push(online ? "online" : "offline");
        count = () => seen.saw("back online with one failed", askedAgain());
        if (online) (failed.clear(), tree.reconnect(T));
      } else if (op === 7) {
        const d = rng.pick(DIRS);
        if (alive.has(d)) for (const x of DIRS) (x === d || x.startsWith(`${d}/`)) && alive.delete(x);
        else if (parentOf(d) === "" || alive.has(parentOf(d))) alive.add(d);
        log.push(`${alive.has(d) ? "make" : "remove"} ${d}`);
      }
      await settle();
      check();
      count();
    }
    if (!online) (log.push("online at last"), failed.clear(), tree.reconnect(T));
    log.push("refresh at last");
    refresh();
    for (let i = 0; i < 60 && calls.length; i++) await answer(0, true);
    check();
    for (const d of tree.expanded()) if (shown(d)) expect([d, alive.has(d), rows().some((r) => r.path === `${d}/at${root}`)]).toEqual([d, true, true]);
    expect([tree.loadingDirs().size, tree.folderError(), tree.loading()]).toEqual([0, null, false]);
  });
  seen.all();
});

test("I60 property: folders opened offline are listed as the connection comes back, without a refresh, and those that failed are asked for again (B337)", async () => {
  const seen = tally("one opened offline", "two opened offline", "one that failed asked for again");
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
    const [before, refused] = [tree.expanded(), tree.folderError()?.folder];
    const offline = ["a", "d"].filter((d) => !before.has(d) && rng.bool());
    log.push(`offline ${offline}`);
    asked.length = 0;
    for (const d of offline) tree.toggle(null, d);
    await settle();
    expect(asked).toEqual([]);
    tree.reconnect(T);
    await settle();
    expect([...asked].sort()).toEqual([...tree.expanded()].sort());
    expect(tree.rows().filter((r) => r.depth === 1).map((r) => r.path)).toEqual(["a/b", "d/e"].filter((d) => tree.expanded().has(parentOf(d))));
    const late = asked.filter((d) => !before.has(d));
    seen.saw("one opened offline", late.length === 1);
    seen.saw("two opened offline", late.length === 2);
    seen.saw("one that failed asked for again", refused !== undefined && asked.includes(refused));
  });
  seen.all();
});

/** How many orders of up to `left` more steps there are, by the rules alone: whether the folder is open and listed, whether a listing of it and one of the root still count (0 or 1), and how many are out that no longer do. Each listing out lands or fails. */
function orders(left: number, open: boolean, listed: boolean, folder: number, root: number, late: number): number {
  if (left === 0) return 1;
  const then = (...to: [boolean, boolean, number, number, number]) => orders(left - 1, ...to);
  return (
    1 +
    (open ? then(false, listed, folder, root, late) : then(true, listed, listed ? folder : 1, root, late)) +
    then(open, listed, 0, 1, late + folder + root) +
    (folder && then(open, true, 0, root, late) + then(open, listed, 0, root, late)) +
    (root && then(open, false, open ? 1 : 0, 0, late + folder) + then(open, listed, folder, 0, late)) +
    (late && 2 * late * then(open, listed, folder, root, late - 1))
  );
}

test("I60 exhaustive: over every order of up to 6 openings and foldings of a root's one folder, refreshes, and answers and failures of any listing still out, nothing shows as loading once every call is answered, and an open folder is listed by the next reconnect at the latest", async () => {
  let cases = 0;
  /** Replays `ops`; gives how many listings are out after them. */
  const run = async (ops: readonly string[]): Promise<number> => {
    const calls: ((ok: boolean) => void)[] = [];
    const tree = createFolders((_, folder) => new Promise((resolve, reject) => calls.push((ok) => (ok ? resolve([folder === null ? { path: "a", dir: true, changed: false } : { path: "a/f", dir: false, changed: false }]) : reject(new Error("denied"))))));
    const answer = async (i: number, ok: boolean) => {
      calls.splice(i, 1)[0](ok);
      await settle();
    };
    void tree.load(T);
    await answer(0, true);
    for (const op of ops) {
      const [what, i] = op.split(" ");
      if (what === "toggle") tree.toggle(T, "a");
      else if (what === "refresh") void tree.load(T);
      else await answer(Number(i), what === "ok");
      await settle();
    }
    const [log, out] = [ops.join(", "), calls.length];
    while (calls.length) await answer(0, true);
    expect([log, "loading", [...tree.loadingDirs()], tree.loading()]).toEqual([log, "loading", [], false]);
    tree.reconnect(T);
    await settle();
    while (calls.length) await answer(0, true);
    expect([log, "listed", tree.rows().some((r) => r.path === "a/f")]).toEqual([log, "listed", tree.expanded().has("a")]);
    cases++;
    return out;
  };
  const error = console.error;
  console.error = () => {};
  try {
    const walk = async (ops: readonly string[]): Promise<void> => {
      if (ops.length < 4) await new Promise((done) => setTimeout(done, 0));
      const out = await run(ops);
      if (ops.length === 6) return;
      for (const op of ["toggle", "refresh"]) await walk([...ops, op]);
      for (let i = 0; i < out; i++) for (const how of ["ok", "no"]) await walk([...ops, `${how} ${i}`]);
    };
    await walk([]);
  } finally {
    console.error = error;
  }
  expect([cases, orders(6, false, false, 0, 0, 0)]).toEqual([4_337, 4_337]);
}, 120_000);

test("T211: a folder gone from the root takes every folder under it off the open ones, one between them folded by hand included", async () => {
  const alive = new Set(DIRS);
  const tree = createFolders(async (_, folder) => [...alive].filter((d) => parentOf(d) === (folder ?? "")).map((path) => ({ path, dir: true, changed: false })));
  await tree.load(T);
  for (const d of ["a", "a/b", "a/b/c"]) {
    tree.toggle(T, d);
    await settle();
  }
  tree.toggle(T, "a/b");
  for (const d of DIRS) if (d.startsWith("a")) alive.delete(d);
  await tree.load(T);
  await settle();
  expect([...tree.expanded()]).toEqual([]);
});

test("I60 exhaustive: over every order of up to 6 openings and foldings of a folder and of the one in it that holds a changed file, refreshes, that one removed and made again, and answers of any listing still out, once every call is answered a failure shows only for a folder its parent lists or the user opened since the last refresh, and after one more refresh with the outer folder open the inner one is open only while it is there, and listed", async () => {
  let [cases, hidden] = [0, 0];
  const dir = (path: string): FileEntry => ({ path, dir: true, changed: false });
  /** Replays `ops`; gives how many listings are out after them. */
  const run = async (ops: readonly string[]): Promise<number> => {
    let there = true;
    /** Whether the last listing asked of the outer folder has the inner one. */
    let listed = true;
    const calls: (() => void)[] = [];
    const tree = createFolders((_, folder) => {
      if (folder === "a") listed = there;
      // As Core does: the root also lists each changed file with the folders above it, and a folder that is gone fails.
      const list = folder === null ? [dir("a"), ...(there ? [dir("a/b"), { path: "a/b/c", dir: false, changed: true }] : [])] : folder === "a" ? (there ? [dir("a/b")] : []) : there ? [{ path: "a/b/c", dir: false, changed: true }, { path: "a/b/f", dir: false, changed: false }] : null;
      return new Promise((resolve, reject) => calls.push(() => (list ? resolve(list) : reject(new Error("not found")))));
    });
    const drain = async () => {
      while (calls.length) {
        calls.shift()!();
        await settle();
      }
    };
    void tree.load(T);
    await drain();
    for (const d of ["a", "a/b"]) {
      tree.toggle(T, d);
      await drain();
    }
    let pressed = false;
    for (const op of ops) {
      if (op === "refresh") {
        pressed = false;
        void tree.load(T);
      } else if (op === "flip") there = !there;
      else if (op.startsWith("ok")) calls.splice(Number(op.slice(3)), 1)[0]();
      else {
        if (op === "a/b" && !tree.expanded().has(op)) pressed = true;
        tree.toggle(T, op);
      }
      await settle();
    }
    const [log, out] = [ops.join(", "), calls.length];
    await drain();
    const failure = tree.folderError()?.folder ?? null;
    if (failure !== null) expect([log, failure, pressed || listed]).toEqual([log, "a/b", true]);
    if (!tree.expanded().has("a/b") && tree.rows().some((r) => r.path === "a/b")) hidden++;
    void tree.load(T);
    await drain();
    expect([log, tree.folderError(), tree.loadingDirs().size]).toEqual([log, null, 0]);
    const open = tree.expanded().has("a/b");
    if (tree.expanded().has("a")) expect([log, open && !there, tree.rows().some((r) => r.path === "a/b/f")]).toEqual([log, false, open]);
    cases++;
    return out;
  };
  const error = console.error;
  console.error = () => {};
  try {
    const walk = async (ops: readonly string[]): Promise<void> => {
      if (ops.length < 4) await new Promise((done) => setTimeout(done, 0));
      const out = await run(ops);
      if (ops.length === 6) return;
      for (const op of ["a", "a/b", "refresh", "flip"]) await walk([...ops, op]);
      for (let i = 0; i < out; i++) await walk([...ops, `ok ${i}`]);
    };
    await walk([]);
  } finally {
    console.error = error;
  }
  expect([cases, hidden > 0]).toEqual([13_195, true]);
}, 120_000);

test("T211: a folder left out of its parent's listing by an ignore rule, shown for a changed file in it, stays open through a refresh", async () => {
  const tree = createFolders(async (_, folder) => (folder === null ? [{ path: "a", dir: true, changed: false }, { path: "a/b", dir: true, changed: false }, { path: "a/b/c", dir: false, changed: true }] : []));
  await tree.load(T);
  for (const d of ["a", "a/b"]) {
    tree.toggle(T, d);
    await settle();
  }
  await tree.load(T);
  await settle();
  expect([[...tree.expanded()], tree.folderError(), tree.rows().some((r) => !r.pinned && r.path === "a/b/c")]).toEqual([["a", "a/b"], null, true]);
});

test("T214: a refresh whose root lists the same again keeps the rows made before, one changed entry shows, and of a folder's listings only what the tree shows is kept", async () => {
  let changed = false;
  const listings: WeakRef<FileEntry[]>[] = [];
  const tree = createFolders(async (_, folder) => {
    const list = folder === null ? [{ path: "a", dir: true, changed: false }, { path: "b", dir: true, changed: false }, { path: "x", dir: false, changed: false }, { path: "y", dir: false, changed }] : [{ path: `${folder}/x`, dir: false, changed: false }];
    if (folder !== null) listings.push(new WeakRef(list));
    return list;
  });
  await tree.load(T);
  const row = (path: string) => tree.rows().find((r) => !r.pinned && r.path === path);
  const before = row("x");
  await tree.load(T);
  expect(row("x") === before).toBe(true);
  for (const d of ["a", "b", "a", "b", "a"]) {
    tree.toggle(T, d);
    await settle();
  }
  expect([row("a/x")?.path, row("b/x")]).toEqual(["a/x", undefined]);
  await new Promise((done) => setTimeout(done, 0));
  expect(listings.map((l) => l.deref())).toEqual([undefined, undefined]);
  changed = true;
  await tree.load(T);
  await settle();
  expect([row("a/x")?.path, tree.rows().find((r) => r.path === "y")?.changed]).toEqual(["a/x", true]);
});
