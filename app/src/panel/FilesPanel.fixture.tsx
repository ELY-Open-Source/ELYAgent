import { mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { FileEntry } from "../protocol/FileEntry";
import type { FileText } from "../protocol/FileText";
import { space, type } from "../ui/tokens";
import { DockPanel } from "./DockPanel";
import { DOCK, dockMax, dockWidth, type PanelMode } from "./model";
import type { FilesTarget } from "./files";
import { FilesPanel } from "./FilesPanel";

const TREES: Record<string, FileEntry[]> = {
  s1: [
    { path: "src/auth.rs", dir: false, changed: true },
    { path: "Cargo.toml", dir: false, changed: false },
    { path: "src", dir: true, changed: false },
    { path: "src/main.rs", dir: false, changed: false },
    { path: "src/deep", dir: true, changed: false },
    { path: "escape.link", dir: false, changed: false },
    { path: "locked", dir: true, changed: false },
  ],
  s2: [
    { path: ".agents", dir: true, changed: false },
    { path: ".agents/skill.md", dir: false, changed: false },
    { path: ".env", dir: false, changed: false },
    { path: "docs", dir: true, changed: false },
    { path: "notes.txt", dir: false, changed: false },
    { path: "huge.log", dir: false, changed: false },
    { path: "blob.bin", dir: false, changed: false },
  ],
  s3: [],
  s4: [{ path: "big.txt", dir: false, changed: true }],
};

const READS: Record<string, Record<string, string>> = {
  s1: {
    "src/auth.rs": "pub fn verify() -> bool {\n    true\n}\n",
    "src/main.rs": "fn main() {}\n",
    "Cargo.toml": "[package]\nname = \"ely\"\n",
  },
  s2: {
    "notes.txt": "hello\n",
  },
};

const DIFFS: Record<string, string> = {
  s1: [
    "diff --git a/src/auth.rs b/src/auth.rs",
    "--- a/src/auth.rs",
    "+++ b/src/auth.rs",
    "@@ -1,3 +1,3 @@",
    " pub fn verify() -> bool {",
    "-    false",
    "+    true",
    " }",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
  ].join("\n"),
  s3: "",
};

function Fixture() {
  const area = signal({ width: 0, height: 0 });
  const mode = signal<PanelMode>("files");
  const want = signal<number>(DOCK.initial);
  const dock = signal(false);
  const current = signal("s1");
  const online = signal(true);
  const holdTree = signal(false);
  const srcGone = signal(false);
  const holdLocked = signal(false);
  const treeCalls = signal(0);
  const diffCalls = signal(0);
  let releaseTree: (() => void) | null = null;

  const folderCalls = signal<string[]>([]);
  const onTree = async (target: FilesTarget, folder: string | null): Promise<FileEntry[]> => {
    if (folder === null) treeCalls.set(treeCalls() + 1);
    else folderCalls.set([...folderCalls(), folder]);
    if ((holdTree() && folder === null) || (holdLocked() && (folder === "locked" || folder === "src/deep"))) {
      await new Promise<void>((r) => (releaseTree = r));
    }
    if (target.session === "s5") {
      throw new Failed({ kind: "too_large", message: "reply is 11500056 bytes; the limit is 4194304" });
    }
    if (folder === "locked" || folder === "src/deep") {
      throw new Failed({ kind: "io", message: `list ${folder}: Access is denied. (os error 5)` });
    }
    if (srcGone() && folder === "src") {
      throw new Failed({ kind: "file_not_found", message: "src" });
    }
    const parent = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
    return (TREES[target.session] ?? []).filter((e) => !(srcGone() && (e.path === "src" || e.path.startsWith("src/")))).filter((e) => parent(e.path) === (folder ?? "") || (folder === null && e.changed));
  };

  const onRead = async (target: FilesTarget, path: string): Promise<FileText> => {
    if (path === "escape.link") {
      throw new Failed({ kind: "outside_dir", message: "../secret is outside the session directory" });
    }
    if (path === "huge.log") {
      throw new Failed({ kind: "too_large", message: "huge.log exceeds limit" });
    }
    if (path === "blob.bin") {
      throw new Failed({ kind: "not_text", message: "blob.bin is binary" });
    }
    const text = READS[target.session]?.[path];
    if (text === undefined) {
      throw new Failed({ kind: "file_not_found", message: path });
    }
    return { text };
  };

  const onDiff = async (target: FilesTarget): Promise<FileText> => {
    diffCalls.set(diffCalls() + 1);
    if (target.session === "s2") {
      throw new Failed({ kind: "no_git", message: "not a git work tree" });
    }
    if (target.session === "s4") {
      throw new Failed({ kind: "too_large", message: "diff is 9000000 bytes; the limit is 4194304" });
    }
    return { text: DIFFS[target.session] ?? "" };
  };

  return (
    <View testID="fixture" class="flex-1 bg-background" style={{ position: "relative" }} onLayout={(e) => area.set(e.bounds.size)}>
      <View style={{ flexDirection: "row", padding: space(4), gap: space(3) }}>
        {(["s1", "s2", "s3", "s4", "s5"] as const).map((sid) => (
          <View testID={`pick-${sid}`} role="button" focusable onPress={() => current.set(sid)}>
            <Text class="text-foreground" style={{ fontSize: type.small.size }}>{sid}</Text>
          </View>
        ))}
        <View testID="panel-toggle" role="button" focusable onPress={() => dock.set(!dock())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>panel</Text>
        </View>
        <View testID="toggle-online" role="button" focusable onPress={() => online.set(!online())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{online() ? "online" : "offline"}</Text>
        </View>
        <View testID="toggle-hold-tree" role="button" focusable onPress={() => holdTree.set(!holdTree())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{holdTree() ? "hold" : "fast"}</Text>
        </View>
        <View testID="toggle-hold-locked" role="button" focusable onPress={() => holdLocked.set(!holdLocked())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{holdLocked() ? "hold locked" : "free locked"}</Text>
        </View>
        <View testID="toggle-src-gone" role="button" focusable onPress={() => srcGone.set(!srcGone())}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>{srcGone() ? "no src" : "src"}</Text>
        </View>
        <View testID="release-tree" role="button" focusable onPress={() => { releaseTree?.(); releaseTree = null; }}>
          <Text class="text-foreground" style={{ fontSize: type.small.size }}>release</Text>
        </View>
        <Text testID="tree-calls" accessibilityLabel={String(treeCalls())} class="text-muted-foreground" style={{ fontSize: type.small.size }}>
          {String(treeCalls())}
        </Text>
        <Text testID="folder-calls" accessibilityLabel={folderCalls().join(",") || "-"} class="text-muted-foreground" style={{ fontSize: type.small.size }}>
          {folderCalls().join(",") || "-"}
        </Text>
        <Text testID="diff-calls" accessibilityLabel={String(diffCalls())} class="text-muted-foreground" style={{ fontSize: type.small.size }}>
          {String(diffCalls())}
        </Text>
      </View>
      <View class="flex-1 flex-row" style={{ minHeight: 0 }}>
        <View class="flex-1" />
        {dock() ? (
          <DockPanel
            mode={mode}
            onMode={(m) => mode.set(m)}
            width={() => dockWidth(want(), area().width)}
            max={() => dockMax(area().width)}
            onWidth={(w) => want.set(dockWidth(w, area().width))}
            onClose={() => dock.set(false)}
            body={(m) => (m === "files" ? (
              <FilesPanel
                target={() => ({ machine: "local", session: current() })}
                online={online}
                onTree={onTree}
                onRead={onRead}
                onDiff={onDiff}
              />
            ) : null)}
          />
        ) : null}
      </View>
    </View>
  );
}

mount(() => <Fixture />);
