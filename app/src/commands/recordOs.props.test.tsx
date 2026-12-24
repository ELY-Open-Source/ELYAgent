import { expect, open, test } from "nsh/test";

/** The keystrokes NSH keeps for the system or itself, as this app met them on NSH 0.10.1; written down here so that a change shows. */
const KEPT = {
  windows: ["alt+f4", "f11", "mod+q"],
  linux: ["alt+f4", "f11", "mod+q"],
  macos: ["mod+ctrl+f", "mod+h", "mod+alt+h", "mod+m", "mod+q"],
};

test("I66 exhaustive: on each desktop system every key the recorder names, with every set of modifiers, records as that keystroke, mod being Command on macOS and Control elsewhere, or is refused for want of a modifier or as one the system keeps; no two defaults meet there", async () => {
  for (const os of ["windows", "linux", "macos"] as const) {
    const app = await open("./Record.props.fixture.tsx", { width: 400, height: 300, platform: os });
    const { os: ran, cases, taken, reserved, wrong } = JSON.parse(app.accessibility("id:found")!.label!) as { os: string; cases: number; taken: number; reserved: string[]; wrong: string[] };
    expect([ran, cases, wrong, reserved]).toEqual([os, (13 + 24 + 48) * 16, [], KEPT[os]]);
    expect(taken).toBe(1251 - KEPT[os].length);
    app.dispose();
  }
});
