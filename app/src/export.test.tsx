import { expect, open, test } from "nsh/test";

type Asked = { link: number; id: number; method: string; params?: { after?: number | null } };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };
const THREAD = Array.from({ length: 450 }, (_, i) => ({ seq: i + 1, at: 0, ...(i % 3 === 0 ? { type: "user", text: `question ${i}`, turn: i / 3 + 1 } : i % 3 === 1 ? { type: "status", status: "running", turn: (i - 1) / 3 + 1 } : { type: "text", text: `answer ${i}` }) }));

type Way = { platform?: "windows" | "ios"; path?: string | null; full?: boolean; cut?: boolean };
/** The whole app with one session, a save dialog that gives `path` and a disk that fills up or a connection that ends on the third page. */
async function whole({ platform = "windows", path = "/out/T.md", full = false, cut = false }: Way = {}) {
  let due: Asked[] = [];
  const disk = new Map<string, string>([["/out/T.md", "old"]]);
  const suggested: string[] = [];
  const reads: { link: number; after: number | null }[] = [];
  const sessions = [{ id: "one", dir: "/w/near", agent: "a", model: "m", title: "Fix: it?", status: "waiting", goal: false, created: 1, active: 1, rev: 1 }];
  const results: Record<string, () => unknown> = { "sessions.list": () => ({ sessions, more: false }), "agents.list": () => ({ agents: [AGENT], catalog: null }), "workflows.list": () => [], "automations.list": () => [], "link.get": () => ({ via: null, online: false, revoked: false, expired: false }), "session.git": () => null, "skills.list": () => ({ skills: [], more: false }), "thread.turns": () => ({ turns: [], more: false }) };
  const app = await open("./App.props.fixture.tsx", {
    width: platform === "ios" ? 390 : 1200, height: 800, platform, reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "nsh/desktop": { pickSavePath: (o: { fileName: string }) => (suggested.push(o.fileName), path) },
      "ely/app": {
        "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current",
        "ExportFile.begin": (p: string) => (disk.set(`${p}.part`, ""), `${p}.part`),
        "ExportFile.append": (p: string, text: string) => {
          if (full && disk.get(p)!.length > 2_000) throw new Error("disk full");
          disk.set(p, disk.get(p)! + text);
        },
        "ExportFile.finish": (p: string, to: string) => (disk.set(to, disk.get(p)!), void disk.delete(p)),
        "ExportFile.cancel": (p: string) => void disk.delete(p),
      },
    } as never,
  });
  const answer = async () => {
    for (let round = 0; round < 40 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) {
        const reply = (result: unknown) => ({ type: "reply", id: a.id, reply: { method: a.method, result } });
        if (cut && a.params?.after === 400) {
          await app.host.send("cut", "local");
          continue;
        }
        if (a.method === "thread.read") reads.push({ link: a.link, after: a.params?.after ?? null });
        const frames = a.method === "dial" ? [{ type: "hello", version: 4 }] : a.method === "thread.read" ? ([reply(THREAD.slice(a.params?.after ?? 250).slice(0, 200))]) : a.method in results ? [reply(results[a.method]())] : [{ type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }];
        await app.host.send("frames", { link: a.link, frames });
      }
    }
  };
  await app.waitUntil(() => due.length > 0);
  await answer();
  const until = async (sel: string) => {
    for (let i = 0; i < 50 && !app.shows(sel); i++) {
      await app.wait(10);
      await answer();
    }
    expect([sel, app.shows(sel)]).toEqual([sel, true]);
  };
  return { app, answer, until, disk, suggested, reads };
}

test("T226: the session's menu and the command palette save the whole thread as Markdown, neither to be had while an export runs, read on a connection of its own while the open conversation keeps its own", async () => {
  for (const way of ["menu", "palette"] as const) {
    const { app, answer, until, disk, suggested, reads } = await whole();
    await until("id:session:local:one");
    await app.press("id:session:local:one");
    await answer();
    const link = reads[0].link;
    if (way === "menu") {
      await app.rightClick("id:session:local:one");
      expect(app.menu()!.map((m) => m.label)).toEqual(["Pin", "Rename", "Archive", "Export session", "Delete session"]);
      await app.chooseMenuItem("Export session");
    } else {
      await app.keyboard.press("mod+k");
      await app.waitFor("id:palette-field");
      await app.type("id:palette-field", "export session");
      await app.keyboard.press("enter");
    }
    // The thread is not answered yet: one export at a time.
    await app.waitFor("id:export");
    await app.rightClick("id:session:local:one");
    expect(app.menu()!.map((m) => m.disabled)).toEqual([false, false, false, true, false]);
    await app.closeMenu();
    await app.keyboard.press("mod+k");
    await app.type("id:palette-field", "export session");
    expect(app.shows("id:palette:export")).toBe(false);
    await app.keyboard.press("escape");
    await until("text:Exported");
    expect([...disk.keys()]).toEqual(["/out/T.md"]);
    const text = disk.get("/out/T.md")!;
    expect(text.startsWith("# Fix: it?\n\n- Folder: /w/near\n- Agent and model: Agent A · m\n- ")).toBe(true);
    expect([text.split("question ").length - 1, text.split("answer ").length - 1, suggested]).toEqual([150, 150, ["Fix it.md"]]);
    const own = reads.filter((r) => r.link !== link);
    expect([own.map((r) => r.after), new Set(own.map((r) => r.link)).size]).toEqual([[null, 0, 200, 400], 1]);
  }
});

test("T226: an export the user calls off writes nothing; one whose connection ends or whose disk is full says so, leaves the file there as it was and no part of its own", async () => {
  for (const [how, said] of [[{ path: null }, null], [{ cut: true }, "connection closed"], [{ full: true }, "disk full"]] as const) {
    const { app, answer, until, disk } = await whole(how);
    await until("id:session:local:one");
    await app.rightClick("id:session:local:one");
    await app.chooseMenuItem("Export session");
    if (said === null) {
      await app.wait(50);
      await answer();
      expect(app.shows("id:export")).toBe(false);
    } else {
      await until(`text:Export failed: ${said}`);
      await app.press("id:export");
      expect(app.shows("id:export")).toBe(false);
    }
    expect([...disk]).toEqual([["/out/T.md", "old"]]);
  }
});
