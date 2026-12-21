import { computed, type JSX } from "nsh";
import type { SendKey } from "../commands/shortcuts";
import type { machineCatalogs } from "../net/catalog";
import { cachedLevelsFor } from "../composer/model";
import type { Core, ThreadView } from "../net/core";
import type { Session } from "../protocol/Session";
import type { createMachineRpc } from "../session/actions";
import type { ThreadSelection } from "../tree/model";
import { ChangesPanel, latestTurn } from "./ChangesPanel";
import { FilesPanel } from "./FilesPanel";
import type { FollowupStore } from "./followup";
import { FollowupPanel } from "./FollowupPanel";
import { GitBar } from "./GitBar";
import type { PanelMode } from "./model";
import { WorkersPanel } from "./WorkersPanel";

export type SessionPanelDeps = {
  desktop: boolean;
  selected: () => ThreadSelection | null;
  session: () => Session | null;
  mainView: () => ThreadView | null;
  mainMachine: () => string | null;
  isWorker: () => boolean;
  online: () => boolean;
  coreFor: (machine: string | null | undefined) => Core | null;
  catalogs: ReturnType<typeof machineCatalogs>;
  rpc: ReturnType<typeof createMachineRpc>;
  followups: FollowupStore;
  pick: (next: ThreadSelection) => void;
  onWorkerBack: () => void;
  workerFlow: () => JSX.Element | null;
  sendKey: () => SendKey | null;
};

/** The dock body of the selected session for each panel tab: changes with git, files, Workers and follow-ups. */
export function createSessionPanel(deps: SessionPanelDeps): (mode: PanelMode) => JSX.Element {
  const { selected, session, online, rpc } = deps;
  const target = () => {
    const cur = selected();
    return cur ? { machine: cur.machine, session: cur.session } : null;
  };
  const mainTurn = computed(() => {
    const sel = selected();
    const main = deps.mainView();
    return sel && main && main.session === sel.session && deps.mainMachine() === sel.machine ? latestTurn(main.events()) : null;
  });

  const followup = () => (
    <FollowupPanel
      target={target}
      store={deps.followups}
      online={online}
      forkable={() => {
        const s = session();
        const caps = s ? deps.catalogs.agents().find((a) => a.decl.id === s.agent)?.caps : undefined;
        return caps ? caps.fork : null;
      }}
      onAsk={rpc.askFollowup}
      agents={deps.catalogs.agents}
      agent={() => session()?.agent ?? null}
      model={() => session()?.model ?? null}
      level={() => session()?.level ?? null}
      levels={(agent, model) => cachedLevelsFor(deps.catalogs.agentCatalog(selected()?.machine ?? null, agent), model)}
      sendKey={deps.sendKey}
    />
  );

  const files = () => <FilesPanel target={target} online={online} onTree={rpc.listFiles} onRead={rpc.readFile} onDiff={rpc.diffFiles} />;

  return (mode) => {
    if (mode === "files") return files();
    if (mode === "followup") return followup();
    if (mode === "workers") {
      return (
        <WorkersPanel
          workers={() => session()?.workers ?? []}
          agents={deps.catalogs.agents}
          open={() => (deps.desktop && deps.isWorker() ? selected()!.thread : null)}
          online={online}
          onOpen={(role) => {
            const cur = selected();
            if (cur) deps.pick({ ...cur, thread: role });
          }}
          onBack={deps.onWorkerBack}
          flow={deps.workerFlow}
        />
      );
    }
    return (
      <ChangesPanel
        target={target}
        turn={mainTurn}
        running={() => session()?.status === "running"}
        online={online}
        onDiff={rpc.turnDiff}
        more={() => {
          const main = deps.mainView();
          return main !== null && !main.complete();
        }}
        onOlder={() => {
          const sel = selected();
          const main = deps.mainView();
          if (sel && main) void deps.coreFor(sel.machine)?.older(main);
        }}
        git={<GitBar target={target} online={online} running={() => session()?.status === "running"} stamp={() => `${session()?.ended ?? 0}:${session()?.status}:${mainTurn() ?? 0}`} title={() => session()?.title ?? ""} onGit={rpc.git} />}
      />
    );
  };
}
