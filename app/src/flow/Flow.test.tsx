import { expect, open, test, type App } from "nsh/test";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

/** Whether any part of the view `selector` names lies inside the window. */
function inView(app: App, selector: string): boolean {
  const box = app.layout(selector);
  return box !== null && box.y + box.height > 0 && box.y < VIEW.height;
}

test("the 4 blocks: user message, joined Markdown text, a tool call that opens to its input and output, a consult row that opens its Worker", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await app.waitFor("text:Fix the login timeout");
  expect(app.count("id:text:text:3")).toBe(1);
  expect(app.shows("text:Read auth.rs")).toBe(true);
  expect(app.shows("id:tool-icon:t1")).toBe(true);
  expect(app.shows("text:Run command")).toBe(true);
  expect(app.shows("id:tool-icon:t2")).toBe(true);
  expect(app.shows("id:failed:t2")).toBe(true);
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(false);
  expect(app.shows("id:input:t1")).toBe(false);

  await app.press("id:tool:t1");
  await app.waitFor("id:output:t1");
  expect(app.shows("id:path:t1") && app.shows("text:src/auth.rs")).toBe(true);
  expect(app.shows("id:input:t1")).toBe(false);
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(true);
  await app.press("id:tool:t1");
  await app.waitUntil(() => !app.shows("id:output:t1"));
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(false);

  await app.press("id:tool:t2");
  await app.waitFor("id:output:t2");
  expect(app.shows("id:input:t2")).toBe(false);

  expect(app.shows("text:Asked reviewer · 1m 15s")).toBe(true);
  expect(app.accessibility("id:consult:consult:7")!.label).toBe("Open reviewer thread");
  await app.press("id:consult:consult:7");
  await app.waitFor("text:opened:reviewer");
});

test("a tool call pressed again while it closes stays open", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await app.waitFor("id:tool:t1");
  await app.press("id:tool:t1");
  await app.waitFor("id:output:t1");
  await app.press("id:tool:t1");
  await app.press("id:tool:t1");
  await app.wait(1000);
  expect(app.shows("id:output:t1")).toBe(true);
  expect(app.accessibility("id:tool:t1")!.expanded).toBe(true);
});

test("a stuck session ends the flow with its reason and Continue", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await app.waitFor("id:stuck");
  expect(app.shows("text:No progress for 3 turns")).toBe(true);
  expect(app.shows("id:stuck-detail")).toBe(false);
  await app.press("id:continue");
  await app.waitFor("text:continue:1");
});

test("a failure with no copy of its own shows the raw error under the reason", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "failed" } });
  await app.waitFor("id:stuck");
  expect(app.shows("text:Agent failed; session stopped")).toBe(true);
  expect(app.shows("text:agent exited with code 1")).toBe(true);
});

test("the desktop sets the thread in the compact type, the phone keeps its larger type", async () => {
  const desktop = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "blocks" } });
  await desktop.waitFor("text:Fix the login timeout");
  expect(desktop.spanStyle("text:Fix the login timeout").fontSize).toBe(13);
  expect(desktop.spanStyle("text:Fix the login timeout").lineHeight).toBe(20);
  expect(desktop.spanStyle("text:No progress for 3 turns").lineHeight).toBe(20);
  const phone = await open("./Flow.fixture.tsx", { width: 390, height: 844, platform: "ios", storage: { scenario: "blocks" } });
  await phone.waitFor("text:Fix the login timeout");
  expect(phone.spanStyle("text:Fix the login timeout").fontSize).toBe(16);
  expect(phone.spanStyle("text:Fix the login timeout").lineHeight).toBe(24);
});

test("Markdown uses only weights the shipped fonts have: bold text 700, code 400 wherever it stands (A102)", async () => {
  for (const view of [VIEW, { width: 390, height: 844, platform: "ios" } as const]) {
    const app = await open("./Flow.fixture.tsx", { ...view, storage: { scenario: "markdown" } });
    await app.waitFor("text:Title alpha");
    const styles = (texts: string[]) => texts.map((text) => [text, app.spanStyle(`text:${text}`).fontFamily ?? "IBM Plex Sans SC", app.spanStyle(`text:${text}`).fontWeight]);
    expect(styles(["Title", "Bold", "Column", "plain"])).toEqual([["Title", "IBM Plex Sans SC", 700], ["Bold", "IBM Plex Sans SC", 700], ["Column", "IBM Plex Sans SC", 400], ["plain", "IBM Plex Sans SC", 400]]);
    expect(styles(["alpha", "beta", "gamma", "Esc", "delta"])).toEqual(["alpha", "beta", "gamma", "Esc", "delta"].map((text) => [text, "Maple Mono NF CN", 400]));
  }
});

test("the flow opens at the newest page and reads the page before it near the top", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "long" } });
  await app.waitFor("text:message 60");
  expect(inView(app, "text:message 31")).toBe(false);
  expect(app.shows("text:older:0")).toBe(true);
  for (let i = 0; i < 20 && !app.shows("text:message 1"); i++) await app.wheel("id:flow", { y: -1000 });
  expect(app.shows("text:older:0")).toBe(false);
  expect(app.shows("text:message 1")).toBe(true);
});

test("older pages that join into one row that fits the window are read until the thread's start", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "merged" } });
  await app.waitFor("text:first message");
  expect(app.count("id:text:text:2")).toBe(1);
  expect(app.shows("text:older:3")).toBe(true);
});

test("Continue is disabled while Core is not connected", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "offline" } });
  await app.waitFor("id:continue");
  expect(app.accessibility("id:continue")!.disabled).toBe(true);
});

test("a first row taller than the window read from its bottom reads no older page until the top comes near", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "tall" } });
  await app.waitFor("text:paragraph 600");
  await app.wait(500);
  expect(app.shows("text:older:0")).toBe(true);
  for (let i = 0; i < 40 && app.shows("text:older:0"); i++) await app.wheel("id:flow", { y: -1000 });
  expect(app.shows("text:older:1")).toBe(true);
  await app.wait(1000);
  expect(app.shows("text:older:1")).toBe(true);
});

test("offline, nothing is read at the top; reconnecting reads the older pages without another scroll", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "merged-offline" } });
  await app.waitFor("text:older:0");
  await app.wait(500);
  expect(app.shows("text:older:0")).toBe(true);
  await app.press("id:reconnect");
  await app.waitFor("text:first message");
  expect(app.shows("text:older:3")).toBe(true);
});

test("a consult row is disabled while Core is not connected", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "offline" } });
  await app.waitFor("id:consult:consult:7");
  expect(app.accessibility("id:consult:consult:7")!.disabled).toBe(true);
});

for (const [scenario, row] of [["tall", "the first row"], ["mixed", "a row after the page's own rows"], ["crowd", "a row after page rows taller than the window"]] as const) {
  test(`text read from an older page into ${row} leaves the shown text in place and reads one page`, async () => {
    const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: `${scenario}-offline` } });
    await app.waitFor("text:paragraph 600");
    for (let i = 0; i < 40 && !app.shows("text:paragraph 402"); i++) await app.wheel("id:flow", { y: -1000 });
    for (let i = 0; i < 40; i++) await app.wheel("id:flow", { y: -1000 }).catch(() => undefined);
    await app.scroll("id:flow", 300);
    const before = app.layout("text:paragraph 410")!.y;
    await app.press("id:reconnect");
    await app.waitFor("text:older:1");
    await app.wait(1000);
    expect(app.shows("text:older:1")).toBe(true);
    expect(Math.abs(app.layout("text:paragraph 410")!.y - before)).toBeLessThan(24);
  });
}

test("T133 T27③: a scroll made while an older page is on the way stays in place when the page lands", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "tall-offline-held" } });
  await app.waitFor("text:paragraph 600");
  for (let i = 0; i < 40 && !app.shows("text:paragraph 402"); i++) await app.wheel("id:flow", { y: -1000 });
  for (let i = 0; i < 40; i++) await app.wheel("id:flow", { y: -1000 }).catch(() => undefined);
  await app.scroll("id:flow", 300);
  await app.press("id:reconnect");
  await app.wait(300);
  await app.scroll("id:flow", 200);
  const mark = Array.from({ length: 40 }, (_, i) => `text:paragraph ${405 + i}`).find((m) => inView(app, m))!;
  const before = app.layout(mark)!.y;
  await app.press("id:release-older");
  await app.waitFor("text:older:1");
  await app.wait(1000);
  expect(Math.abs(app.layout(mark)!.y - before)).toBeLessThan(24);
});

const held = (app: App) => app.texts().find((x) => x.startsWith("held:"))!.slice(5).split("-").map(Number);

for (const reading of [false, true]) {
  test(`T205: rows are dropped while events keep coming, with the list ${reading ? "scrolled up, which stays in place" : "at its end, which it keeps following"}`, async () => {
    const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "growing" } });
    await app.waitUntil(() => held(app)[0] > 400);
    const first = held(app)[0];
    await app.press("id:stream");
    await app.waitUntil(() => held(app)[1] >= 900, { timeout: 15_000 });
    if (reading) {
      await app.wheel("id:flow", { y: -500 });
      expect(inView(app, `text:line ${held(app)[1]}`)).toBe(false);
    }
    const mark = Array.from({ length: 900 }, (_, i) => `text:line ${1600 - i}`).find((m) => app.count(m) && inView(app, m))!;
    const y = app.layout(mark)!.y;
    await app.waitUntil(() => held(app)[0] > first, { timeout: 10_000 });
    if (reading) expect(Math.abs(app.layout(mark)!.y - y)).toBeLessThan(2);
    await app.waitUntil(() => held(app)[1] === 1600, { timeout: 10_000 });
    // Kept from the first drop on, the thread would have grown to 1100.
    expect(Number(app.texts().find((x) => x.startsWith("peak:"))!.slice(5))).toBeLessThan(reading ? 1000 : 800);
    if (!reading) await app.waitUntil(() => inView(app, "text:line 1600"));
  });
}

test("T205: pages read back are dropped again on scrolling down, without a new event", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "growing" } });
  await app.waitUntil(() => held(app)[0] > 400);
  for (let i = 0; i < 60 && held(app)[0] > 1; i++) await app.wheel("id:flow", { y: -2000 });
  expect(held(app)).toEqual([1, 700]);
  for (let i = 0; i < 80 && !inView(app, "text:line 700"); i++) await app.wheel("id:flow", { y: 2000 });
  await app.waitUntil(() => held(app)[1] - held(app)[0] < 600);
  expect(inView(app, "text:line 700")).toBe(true);
});

test("T205: the changes of a dropped turn are let go, and read again once its page is back", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "turns" } });
  await app.waitUntil(() => held(app)[0] > 100);
  const read = () => app.texts().find((x) => x.startsWith("reads:"))!.slice(6).split(",").map(Number);
  // The last turn dropped after its read.
  const turn = read().findLast((x) => x <= 10 + (held(app)[0] - 3) / 2)!;
  const reads = () => read().filter((x) => x === turn).length;
  expect(reads()).toBe(1);
  for (let i = 0; i < 160 && reads() < 2; i++) await app.wheel("id:flow", { y: -2000 });
  await app.waitUntil(() => reads() === 2);
});

test("T205: changes still queued when their turn is dropped are read once after its page is back", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "turns-queued" } });
  await app.waitUntil(() => held(app)[0] > 100);
  const turn = Math.floor(10 + (held(app)[0] - 3) / 2);
  const reads = () => app.texts().find((x) => x.startsWith("reads:"))!.slice(6).split(",").map(Number);
  for (let i = 0; i < 40 && app.shows("text:older:0"); i++) await app.wheel("id:flow", { y: -2000 });
  await app.waitFor("text:older:1");
  expect(reads()).toEqual([10]);
  await app.press("id:release-older");
  await app.waitUntil(() => reads().includes(359));
  await app.wait(300);
  expect(reads().filter((x) => x === turn).length).toBe(1);
});

test("T205: rows far above the viewport are dropped as a thread grows, the shown text stays in place, and scrolling up reads them back", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "growing" } });
  await app.waitFor("text:line 700");
  await app.press("id:grow");
  await app.waitUntil(() => held(app)[0] > 400);
  const before = held(app)[0];
  for (const last of [900, 1000, 1100]) {
    await app.press("id:grow");
    await app.waitUntil(() => inView(app, `text:line ${last}`));
  }
  for (let i = 0; i < 2; i++) await app.scroll("id:flow", -400);
  const mark = Array.from({ length: 100 }, (_, i) => `text:line ${1100 - i}`).find((m) => inView(app, m))!;
  const y = app.layout(mark)!.y;
  await app.press("id:grow");
  await app.waitUntil(() => held(app)[0] > before && held(app)[1] === 1200);
  await app.wait(300);
  expect(Math.abs(app.layout(mark)!.y - y)).toBeLessThan(2);
  const first = held(app)[0];
  expect(app.shows("text:older:0")).toBe(true);
  for (let i = 0; i < 40 && app.shows("text:older:0"); i++) await app.wheel("id:flow", { y: -2000 });
  await app.waitUntil(() => held(app)[0] === first - 200);
  for (let i = 0; i < 20 && !inView(app, `text:line ${first - 1}`); i++) await app.wheel("id:flow", { y: -200 });
  expect(inView(app, `text:line ${first - 1}`)).toBe(true);
});

test("T133 T27①: a list scrolled down out of reach of the top it came to while Core was away reads nothing once it is back, and a page on coming near again", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "long-offline" } });
  await app.waitFor("text:message 60");
  for (let i = 0; i < 20 && !inView(app, "text:message 31"); i++) await app.wheel("id:flow", { y: -1000 });
  await app.wait(300);
  for (let i = 0; i < 3; i++) await app.wheel("id:flow", { y: 1000 });
  expect(inView(app, "text:message 31")).toBe(false);
  expect(app.shows("text:older:0")).toBe(true);
  await app.press("id:reconnect");
  await app.wait(300);
  expect(app.shows("text:older:0")).toBe(true);
  for (let i = 0; i < 20 && app.shows("text:older:0"); i++) await app.wheel("id:flow", { y: -300 });
  await app.waitFor("text:older:1");
});

test("T133 T27①: a thread read to its start that reaches the top while Core is away reads nothing on reconnecting and stays live", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "long" } });
  await app.waitFor("text:message 60");
  for (let i = 0; i < 20 && !app.shows("text:message 1"); i++) await app.wheel("id:flow", { y: -1000 });
  await app.press("id:disconnect");
  await app.scroll("id:flow", 1000);
  for (let i = 0; i < 2; i++) await app.wheel("id:flow", { y: -1000 }).catch(() => undefined);
  await app.press("id:count-asks");
  const before = Number(app.texts().find((x) => x.startsWith("asks:"))!.slice(5));
  await app.press("id:reconnect");
  await app.wait(500);
  await app.press("id:count-asks");
  const after = Number(app.texts().find((x) => x.startsWith("asks:"))!.slice(5));
  expect(after - before).toBeLessThan(50);
  expect(app.shows("text:older:1")).toBe(true);
  expect(app.shows("text:message 1")).toBe(true);
});

test("multi-line tool titles prefer input.description or the first non-empty line and show tool-kind icons", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "sanitized" } });
  await app.press("text:Ran 1 command · Searched 1 time");
  await app.waitFor("id:tool:m1");
  expect(app.accessibility("id:tool:m1")!.label).toBe("Run Core lint and tests");
  expect(app.shows("text:Run Core lint and tests")).toBe(true);
  expect(app.shows("id:tool-icon:m1")).toBe(true);
  expect(app.accessibility("id:tool:m2")!.label).toBe("git status --short");
  expect(app.shows("text:git status --short")).toBe(true);
  expect(app.shows("id:tool-icon:m2")).toBe(true);
});

test("A109: only tool calls fold: thoughts, text and replies show, each call is a closed row, and the running one glows above the working line", async () => {
  for (const view of [VIEW, { width: 390, height: 844, platform: "ios" } as const]) {
    const app = await open("./Flow.fixture.tsx", { ...view, storage: { scenario: "work" } });
    await app.waitFor("id:tool:w4");
    for (const text of ["Plan the change", "Editing now.", "Done, tests pass."]) expect([text, app.shows(`text:${text}`)]).toEqual([text, true]);
    const line = "calls:tool:6";
    expect(app.accessibility(`id:${line}`)).toMatchObject({ expanded: false, label: "Edited 1 file · Ran 1 command · 1 failed" });
    expect(app.shows("id:tool:w2") || app.shows("id:tool:w3")).toBe(false);
    await app.press(`id:${line}`);
    await app.waitFor("id:tool:w3");
    for (const id of ["w1", "w2", "w3", "w4"]) expect([id, app.accessibility(`id:tool:${id}`)!.expanded]).toEqual([id, false]);
    const tops = ["id:thought:2", "id:tool:w1", "id:text:text:5", `id:${line}`, "id:tool:w2", "id:tool:w3", "id:text:text:8", "id:tool:w4", "id:working"].map((at) => app.layout(at)!.y);
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(app.shows("id:failed:w3")).toBe(true);
    expect(app.shows("id:running:w4 >> text:cargo test")).toBe(true);
    expect(app.texts().some((x) => /^Working · \d+s$/.test(x))).toBe(true);
    expect(app.shows("id:worked:text:8 >> text:Worked for 1m 12s")).toBe(true);
  }
});

test("a Worker thread with no status event loaded runs: its running call and working line glow without the session's status", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "worker" } });
  await app.waitFor("id:running:w4");
  expect(app.shows("id:working")).toBe(true);
});

test("a call left running when its turn got stuck does not glow", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "stale" } });
  await app.waitFor("id:tool:s1");
  expect(app.shows("id:running:s1")).toBe(false);
  expect(app.shows("id:working")).toBe(false);
});

test("A110 A119: in a long turn of calls the pages above are read only until the lines they fold into fill the window or the thread starts, and an opened line shows its calls and reads nothing", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "turn" } });
  await app.waitFor("text:Do it all");
  await app.wait(500);
  expect(app.shows("text:older:3")).toBe(true);
  expect(app.shows("id:tool:call600")).toBe(false);
  const y = app.layout("text:Read 90 files")!.y;
  await app.press("text:Read 90 files");
  await app.waitFor("id:tool:call512");
  await app.wait(500);
  // The window still held every line, so the content first grows upward to fill it, then the pressed line stays in view.
  expect(app.layout("text:Read 90 files")!.y <= y).toBe(true);
  expect(app.shows("text:older:3")).toBe(true);
});

test("a tool call opened by hand stays open when its start arrives in an older page", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "split-offline" } });
  await app.waitFor("id:tool:c1");
  await app.press("id:tool:c1");
  await app.waitFor("id:output:c1");
  await app.press("id:reconnect");
  await app.waitFor("text:Build it");
  expect(app.accessibility("id:tool:c1")!.expanded).toBe(true);
  expect(app.shows("id:command:c1")).toBe(true);
  expect(app.shows("id:output:c1")).toBe(true);
});

test("an opened call shows by kind: a command with its output and exit code, a real diff, a search result; a failed edit adds its output", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "kinds" } });
  await app.press("text:Ran 3 commands · Edited 2 files · Searched 1 time · Read 1 file");
  /** Opens one call, checks it, and closes it again, so each row stays in the window. */
  const opened = async (id: string, ready: string, check: () => void) => {
    await app.waitFor(`id:tool:${id}`);
    await app.press(`id:tool:${id}`);
    await app.waitFor(ready);
    check();
    await app.press(`id:tool:${id}`);
    await app.waitUntil(() => !app.shows(ready));
  };
  await opened("k1", "id:exit:k1", () => {
    expect(app.shows("id:command:k1 >> text:cargo test")).toBe(true);
    expect(app.shows("id:output:k1 >> text:error: 1 test failed")).toBe(true);
    expect(app.shows("id:output:k1 >> text:Exit code 2")).toBe(false);
    expect(app.shows("text:Exit code 2")).toBe(true);
  });
  await opened("k2", "id:diff:k2:0", () => {
    expect(app.accessibility("id:diff:k2:0")!.label).toBe("Diff for src/a.rs");
    expect(app.shows("id:output:k2")).toBe(false);
    expect(app.shows("id:input:k2")).toBe(false);
  });
  await opened("k3", "id:output:k3", () => {
    expect(app.shows("id:output:k3 >> text:Results")).toBe(true);
    expect(app.shows("id:input:k3")).toBe(false);
  });
  await opened("k4", "id:diff:k4:0", () => {
    expect(app.shows("text:src/b.rs")).toBe(true);
    expect(app.shows("id:output:k4 >> text:file changed on disk")).toBe(true);
  });
  await opened("k5", "id:path:k5", () => expect(app.shows("text:src/A.rs") && !app.shows("text:SRC/A.RS")).toBe(true));
  await opened("k6", "id:output:k6", () => {
    expect(app.shows("id:output:k6 >> text:1801 earlier lines")).toBe(true);
    expect(app.texts().some((x) => x.startsWith("1802\n") && x.endsWith("\n2001"))).toBe(true);
    expect(app.shows("id:exit:k6")).toBe(false);
  });
});

test("T165 a tool row tells a command's exit code and time, also on success, and an edit's line counts; terminal output reads as text", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "kinds" } });
  await app.press("text:Ran 3 commands · Edited 2 files · Searched 1 time · Read 1 file");
  await app.waitFor("id:tool:k7");
  expect(app.shows("id:tool-facts:k1") && app.texts().includes("Exit code 2 · 0s")).toBe(true);
  expect(app.shows("id:tool-facts:k2") && app.texts().includes("+1 -0")).toBe(true);
  expect(app.shows("id:tool-facts:k3")).toBe(false);
  expect(app.shows("id:tool-facts:k7") && app.texts().includes("Exit code 0 · 3s")).toBe(true);
  await app.press("id:tool:k7");
  await app.waitFor("id:output:k7");
  expect(app.shows("id:output:k7 >> text:hello")).toBe(true);
  expect(app.shows("id:exit:k7") && app.texts().includes("Exit code 0")).toBe(true);
});

test("a turn shows its latest plan, agent errors inline, Goal done, and the files it changed once it ends", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "timeline" } });
  await app.waitFor("id:changes:1");
  expect(app.shows("id:plan:2:progress") && app.shows("text:1/3")).toBe(true);
  expect(app.accessibility("id:plan:2:step:0")!.label).toBe("Completed");
  expect(app.accessibility("id:plan:2:step:1")!.label).toBe("In progress");
  expect(app.accessibility("id:plan:2:step:2")!.label).toBe("Pending");
  expect(app.shows("id:error:7") && app.shows("text:Agent error") && app.shows("text:rate limited by upstream")).toBe(true);
  expect(app.shows("id:done:8") && app.shows("text:Goal completed")).toBe(true);
  expect(app.shows("text:3 files changed")).toBe(true);
  await app.waitFor("id:changes:4:error");
  expect(app.shows("text:Diff exceeds 4 MB limit") && app.shows("text:diff is 5000000 bytes, over 4194304")).toBe(true);
  expect(app.shows("id:changes:2")).toBe(false);
  expect(app.shows("id:changes:3")).toBe(false);
  expect(app.shows("text:reads:1,2,3,4")).toBe(true);
  await app.press("id:changes-file:1:src/a.rs");
  await app.waitFor("id:changes-diff:1:src/a.rs");
  expect(app.texts().some((x) => x === "@@ -1,2 +1,2 @@\n keep\n-old\n+new")).toBe(true);
  expect(app.accessibility("id:changes-file:1:src/a.rs")!.expanded).toBe(true);
  expect(app.shows("id:changes-diff:1:README.md")).toBe(false);
  await app.press("id:changes-file:1:win.txt");
  await app.waitFor("id:changes-diff:1:win.txt");
  expect(app.texts().some((x) => x === "@@ -1 +1 @@\n-hello␍\n+hello")).toBe(true);
});

test("a read that fails without a reply that stays shows its error and runs again on reconnecting", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "timeline-drop" } });
  await app.waitFor("id:changes:1:error");
  await app.waitFor("text:reads:1,2,3,4");
  expect(app.shows("text:write failed: socket closed")).toBe(true);
  await app.press("id:disconnect");
  await app.press("id:reconnect");
  await app.waitFor("text:3 files changed");
  expect(app.shows("text:reads:1,2,3,4,1")).toBe(true);
  expect(app.shows("id:changes:1:error")).toBe(false);
});

test("a turn whose next checkpoint is missing while the thread runs is read again once it is idle", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "retry-early" } });
  await app.waitFor("text:reads:7");
  await app.wait(300);
  expect(app.shows("id:changes:7")).toBe(false);
  await app.press("id:finish");
  await app.waitFor("id:changes:7");
  await app.waitFor("text:reads:7,7,8");
});

test("a missing checkpoint that answers after the thread went idle is read again", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "retry-slow" } });
  await app.waitFor("text:reads:7");
  await app.press("id:finish");
  await app.waitFor("id:changes:7");
  await app.waitFor("text:reads:7,8,7");
});

test("a Goal retry starts its own turn under a rule: its own calls, and its own changes by the next number", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "retry" } });
  await app.waitFor("id:changes:8");
  expect(app.shows("id:retry:5")).toBe(true);
  expect(app.shows("id:changes:7")).toBe(true);
  expect(app.shows("text:reads:7,8")).toBe(true);
  expect(app.shows("id:tool:r1") && app.shows("id:tool:r2")).toBe(true);
});

test("a Goal waiting to retry shows when it tries next under the live retry rule, and the line leaves once the turn settles", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "retry-wait" } });
  await app.waitFor("id:retry-wait");
  expect(app.texts().some((x) => x === "Waiting to retry at 14:30")).toBe(true);
  await app.press("id:finish");
  await app.waitFor("text:Shipped.");
  expect(app.shows("id:retry-wait")).toBe(false);
});

test("a wait for a usage limit tells the time left, which goes down as it passes and never under a minute", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, clock: {}, storage: { scenario: "limit-wait" } });
  await app.waitFor("id:retry-wait");
  const line = () => app.texts().filter((x) => /Limit reached|Waiting to retry/.test(x));
  expect(line()).toEqual(["Limit reached, resuming in 2h"]);
  await app.clock!.fastForward(61 * 60_000);
  await app.waitFor("text:Limit reached, resuming in 59m");
  await app.clock!.fastForward(80 * 60_000);
  await app.waitFor("text:Limit reached, resuming in 1m");
  expect(line()).toHaveLength(1);
  await app.press("id:finish");
  await app.waitFor("text:Shipped.");
  expect(app.shows("id:retry-wait")).toBe(false);
});

test("a wait Core says is not for a usage limit keeps the retry line", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "limit-wait-false" } });
  await app.waitFor("id:retry-wait");
  expect(app.texts().filter((x) => /Limit reached/.test(x))).toEqual([]);
  expect(app.texts().filter((x) => /^Waiting to retry at \d\d:\d\d$/.test(x))).toHaveLength(1);
});

test("a running turn reads no changes until it ends", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "timeline-running" } });
  await app.waitFor("id:plan:2");
  await app.wait(300);
  expect(app.shows("text:reads:")).toBe(true);
  expect(app.shows("id:changes:1")).toBe(false);
  await app.press("id:finish");
  await app.waitFor("id:changes:1");
  expect(app.shows("text:reads:1")).toBe(true);
});

test("a stuck session's last error shows once, in the footer", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "failed" } });
  await app.waitFor("id:stuck");
  expect(app.count("text:Agent failed; session stopped")).toBe(1);
  expect(app.count("text:agent exited with code 1")).toBe(1);
  expect(app.shows("text:Agent error")).toBe(false);
});

test("a user message copies, puts its text back in the composer, and rewinds its files after asking, with an undo until the next turn", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions" } });
  await app.waitFor("id:rewind:user:1");
  await app.press("id:copy:user:1");
  await app.waitFor("id:copied:user:1");
  await app.press("id:edit:user:1");
  await app.waitFor("text:did:edit Ship it");
  await app.press("id:rewind:user:1");
  await app.waitFor("id:rewind-dialog:user:1");
  expect(app.shows("text:Files only. Conversation kept. Undoable.")).toBe(true);
  await app.press("id:rewind-cancel:user:1");
  await app.wait(300);
  expect(app.shows("text:did:edit Ship it")).toBe(true);
  await app.press("id:rewind:user:1");
  await app.press("id:rewind-confirm:user:1");
  await app.waitFor("id:rewound:user:1");
  expect(app.shows("text:did:edit Ship it,rewind 1")).toBe(true);
  expect(app.shows("text:Files rewound to before this message")).toBe(true);
  await app.press("id:undo:user:1");
  await app.waitFor("text:did:edit Ship it,rewind 1,undo");
  await app.wait(200);
  expect(app.shows("id:rewound:user:1")).toBe(false);
  await app.press("id:rewind:user:1");
  await app.press("id:rewind-confirm:user:1");
  await app.waitFor("id:rewound:user:1");
  await app.press("id:run");
  await app.wait(200);
  expect(app.shows("id:rewound:user:1")).toBe(false);
});

test("a folder without checkpoints offers no rewind, and a rewind Core refuses says a turn or Worker runs", async () => {
  const plain = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-plain" } });
  await plain.waitFor("id:edit:user:1");
  expect(plain.shows("id:copy:user:1")).toBe(true);
  expect(plain.shows("id:rewind:user:1")).toBe(false);
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-refuse" } });
  await app.waitFor("id:rewind:user:1");
  await app.press("id:rewind:user:1");
  await app.press("id:rewind-confirm:user:1");
  await app.waitFor("text:Cannot rewind while a turn or Worker is running");
  expect(app.shows("id:rewound:user:1")).toBe(false);
  expect(app.shows("id:rewind-dialog:user:1")).toBe(true);
});

test("a rewind's note follows Core's published turn, on the turn's first message, and a rewound or checkpoint-less turn offers no second rewind", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions" } });
  await app.waitFor("id:rewind:user:2");
  await app.press("id:rewind:user:2");
  await app.press("id:rewind-confirm:user:2");
  await app.waitFor("id:rewound:user:1");
  expect(app.shows("id:rewound:user:2")).toBe(false);
  expect(app.shows("id:rewind:user:1")).toBe(false);
  expect(app.shows("id:rewind:user:2")).toBe(false);
  const lacking = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-lacking" } });
  await lacking.waitFor("id:rewind:user:1");
  await lacking.press("id:rewind:user:1");
  await lacking.press("id:rewind-confirm:user:1");
  await lacking.waitFor("text:no checkpoint for turn 1");
  expect(lacking.enabled("id:rewind-confirm:user:1")).toBe(false);
  await lacking.press("id:rewind-cancel:user:1");
  await lacking.wait(300);
  expect(lacking.shows("id:rewind:user:1")).toBe(false);
  expect(lacking.shows("id:rewind:user:2")).toBe(false);
});

test("T118: a rewind that failed part way says so, keeps the undo, and the turn can be rewound again", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-partly" } });
  await app.waitFor("id:rewind:user:1");
  await app.press("id:rewind:user:1");
  await app.press("id:rewind-confirm:user:1");
  await app.waitFor("text:b.txt is locked");
  await app.press("id:rewind-cancel:user:1");
  await app.waitFor("id:rewound:user:1");
  expect(app.shows("text:Files partially rewound; undo restores all files")).toBe(true);
  expect(app.shows("text:Files rewound to before this message")).toBe(false);
  expect(app.shows("id:undo:user:1")).toBe(true);
  expect(app.shows("id:rewind:user:1")).toBe(true);
  await app.press("id:undo:user:1");
  await app.waitFor("text:did:rewind 1,undo");
  await app.wait(300);
  expect(app.shows("id:rewound:user:1")).toBe(false);
});

test("lost replies settle from Core's published state: a rewind cannot be confirmed twice, an undone rewind loses its note, a failed undo keeps it", async () => {
  const lost = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-rewind-lost" } });
  await lost.waitFor("id:rewind:user:1");
  await lost.press("id:rewind:user:1");
  await lost.press("id:rewind-confirm:user:1");
  await lost.waitFor("text:socket closed");
  expect(lost.enabled("id:rewind-confirm:user:1")).toBe(false);
  expect(lost.shows("id:rewound:user:1")).toBe(true);
  const undone = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-lost" } });
  await undone.waitFor("id:rewind:user:1");
  await undone.press("id:rewind:user:1");
  await undone.press("id:rewind-confirm:user:1");
  await undone.waitFor("id:undo:user:1");
  await undone.press("id:undo:user:1");
  await undone.waitFor("text:did:rewind 1,undo");
  await undone.wait(300);
  expect(undone.shows("id:rewound:user:1")).toBe(false);
  const fails = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-undo-fails" } });
  await fails.waitFor("id:rewind:user:1");
  await fails.press("id:rewind:user:1");
  await fails.press("id:rewind-confirm:user:1");
  await fails.waitFor("id:undo:user:1");
  await fails.press("id:undo:user:1");
  await fails.waitFor("text:git restore failed");
  expect(fails.shows("id:rewound:user:1")).toBe(true);
  expect(fails.enabled("id:undo:user:1")).toBe(true);
  const race = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "actions-race" } });
  await race.waitFor("id:rewind:user:1");
  await race.press("id:rewind:user:1");
  await race.press("id:rewind-confirm:user:1");
  await race.waitFor("text:did:rewind 1");
  await race.wait(300);
  expect(race.shows("id:rewound:user:1")).toBe(false);
});

test("T226: scrolled away from its end the flow offers the way back, says when something new came, and goes there; a finished answer copies its text and tells when it ended", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "work" }, height: 300 });
  await app.waitFor("id:working");
  await app.wait(300);
  expect(app.count("id:flow-latest")).toBe(0);
  await app.wheel("id:flow", { y: -200 });
  await app.waitFor("id:flow-latest");
  expect(app.accessibility("id:flow-latest")!.label).toBe("Jump to latest");
  await app.press("id:grow");
  await app.waitFor("id:flow-latest-new");
  expect(app.accessibility("id:flow-latest")!.label).toBe("Jump to latest, new content");
  await app.press("id:flow-latest");
  await app.waitUntil(() => app.count("id:flow-latest") === 0);
  const answer = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "work" } });
  await answer.waitFor("id:at:text:8");
  expect(answer.count("id:at:text:5")).toBe(0);
  await answer.press("id:copy:text:8");
  await answer.waitFor("id:copied:text:8");
});

test("on the desktop the actions under a message and an answer stand in the space between rows: it is as wide as any other, and nothing moves when they show", async () => {
  const app = await open("./Flow.fixture.tsx", { ...VIEW, storage: { scenario: "closed" } });
  await app.waitFor("id:changes:7");
  const bottom = (what: string) => app.layout(what)!.y + app.layout(what)!.height;
  const gaps = () => [app.layout("id:tool:e")!.y - bottom("text:Ship it"), app.layout("id:block:changes:7")!.y - bottom("id:text:text:3")];
  const was = gaps();
  const y = app.layout("id:block:changes:7")!.y;
  await app.hover("text:Ship it");
  await app.wait(200);
  await app.hover("id:text:text:3");
  await app.wait(200);
  expect([gaps(), app.layout("id:block:changes:7")!.y]).toEqual([was, y]);
  // 16 below the bubble, whose own padding is 8, and below the answer.
  expect(was).toEqual([24, 16]);
  const [row, text, next] = ["id:actions:text:3", "id:text:text:3", "id:block:changes:7"].map((k) => app.layout(k)!);
  expect([row.height, row.y >= text.y + text.height, row.y + row.height <= next.y]).toEqual([16, true, true]);
});
