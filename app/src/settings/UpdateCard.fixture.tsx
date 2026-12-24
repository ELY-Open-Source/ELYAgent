import { host, mount, signal, Text, View, type OpenUrlResult } from "nsh";
import type { AppUpdate, UpdateProgress } from "nsh/updater";
import { createUpdates, type Updates } from "../net/update";
import type { Release } from "../protocol/Release";
import { UpdateCard } from "./UpdateCard";

type Pending<T> = { resolve: (v: T) => void; reject: (e: Error) => void };

function Fixture() {
  const online = signal(false);
  const busy = signal(false);
  const count = signal({ calls: 0, opens: 0, downloads: 0, restarts: 0, quits: 0 });
  const bump = (k: keyof ReturnType<typeof count>) => count.set({ ...count(), [k]: count()[k] + 1 });
  const updates = signal<Updates | null>(null);
  const releases: Pending<Release>[] = [];
  const found: Pending<AppUpdate | null>[] = [];
  const opening: Pending<OpenUrlResult>[] = [];
  const downloads: (Pending<void> & { progress: (p: UpdateProgress) => void })[] = [];
  const restarts: Pending<void>[] = [];
  const quits: Pending<void>[] = [];
  const pend = <T,>(list: Pending<T>[], k: keyof ReturnType<typeof count>) => {
    bump(k);
    return new Promise<T>((resolve, reject) => list.push({ resolve, reject }));
  };
  /** How the last page open ended. */
  const opened = signal("");
  const last = <T,>(list: T[]) => list[list.length - 1] ?? null;
  const open = (url: string) => {
    console.info(`fixture: open ${url}`);
    const answer = pend(opening, "opens");
    answer.then((r) => opened.set(r.opened ? "ok" : "refuse"), () => opened.set("throw"));
    return answer;
  };
  host.on<string>("source", (kind) => {
    updates.set(
      kind === "core"
        ? createUpdates({ kind: "core", online, call: () => pend(releases, "calls") }, busy, open)
        : createUpdates(
            {
              kind: "app",
              current: "0.1.2",
              check: () => pend(found, "calls"),
              download: (progress) => {
                bump("downloads");
                return new Promise<void>((resolve, reject) => downloads.push({ resolve, reject, progress }));
              },
              restart: () => pend(restarts, "restarts"),
              onQuit: () => pend(quits, "quits"),
            },
            busy,
            open,
          ),
    );
  });
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on<boolean>("busy", (on) => busy.set(Boolean(on)));
  host.on<string>("latest", (v) => {
    last(releases)?.resolve({ current: "0.1.0", latest: v, url: `https://github.com/ELY-Open-Source/ELYAgent/releases/tag/v${v}`, newer: v !== "0.1.0" });
  });
  host.on<string>("found", (how) => {
    const [version, install] = how.split(":");
    last(found)?.resolve(version === "none" ? null : { version, notes: `Notes of ${version}`, url: `https://example.com/Ely-${version}`, canInstall: install === "install", shell: false });
  });
  host.on<string>("fail", (m) => {
    last(releases)?.reject(new Error(m));
    last(found)?.reject(new Error(m));
  });
  host.on<string>("progress", (p) => {
    const [received, total] = p.split("/").map(Number);
    last(downloads)?.progress({ received, total: total || null });
  });
  host.on<string>("downloaded", (how) => (how === "ok" ? last(downloads)?.resolve() : last(downloads)?.reject(new Error(how))));
  host.on<string>("restarted", (how) => last(restarts)?.reject(new Error(how)));
  host.on("quitset", () => last(quits)?.resolve());
  host.on<string>("opened", (how) => {
    const p = last(opening);
    if (how === "ok") p?.resolve({ opened: true });
    else if (how === "refuse") p?.resolve({ opened: false });
    else p?.reject(new TypeError("refused"));
  });
  const probe = () => {
    const c = count();
    return `calls:${c.calls} opens:${c.opens} downloads:${c.downloads} restarts:${c.restarts} quits:${c.quits}`;
  };
  return (
    <View style={{ flex: 1 }}>
      <Text testID="probe" accessibilityLabel={`${probe()} opened:${opened()}`}>{probe()}</Text>
      {updates() ? <UpdateCard update={updates()!} /> : null}
    </View>
  );
}

mount(() => <Fixture />);
