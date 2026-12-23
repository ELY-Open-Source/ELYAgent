import { cleanup, effect, untracked } from "nsh";
import type { machineCatalogs } from "../net/catalog";
import type { AgentInfo } from "../protocol/AgentInfo";
import { needsLogin } from "../settings/AgentLogin";
import { CHECK_POLL_MS } from "../settings/AgentsPage";
import { canCreate, type MachineSessions } from "../tree/model";

export type FirstRunDeps = {
  desktop: boolean;
  machines: () => readonly MachineSessions[];
  /** The machine the new session goes to. */
  machine: () => string | null;
  settingsOpen: () => boolean;
  catalogs: Pick<ReturnType<typeof machineCatalogs>, "fetchAgents" | "fetchAgentCatalog" | "isSigningIn" | "listedAgents" | "agentsFailed">;
};

/** The first-run card's agents: shown on a desktop with a machine online and no session anywhere, read again as settings close. */
export function createFirstRun(deps: FirstRunDeps) {
  const { catalogs, machine } = deps;
  const failed = (e: unknown) => console.error(`app: agents.list for the first-run card failed: ${e}`);
  const shown = () => deps.desktop && canCreate(deps.machines()) && deps.machines().every((m) => m.sessions.length === 0);
  /** Only a handshake sees a sign-in made in a terminal, so of the agents the card counts as needing one and not signing in now, one that asked for a login is probed, and a failed streaming self-check runs again. */
  const recheck = (id: string) =>
    void catalogs
      .fetchAgents(id)
      .then((res) => {
        const stale = res.agents.filter((a) => (a.login || needsLogin(a)) && !catalogs.isSigningIn(id, a.decl.id));
        const checks = stale.some((a) => a.builtin === false && a.checks?.stream?.result === "fail") ? [catalogs.fetchAgents(id, true).then(() => undefined)] : [];
        const probes = stale.filter((a) => a.login).map((a) => catalogs.fetchAgentCatalog(id, a.decl.id, true).then(() => undefined));
        return Promise.all([...checks, ...probes].map((p) => p.catch((e: unknown) => console.error(`app: sign-in recheck for the first-run card failed on ${id}: ${e}`))));
      })
      .catch(failed);
  effect(() => {
    if (deps.settingsOpen()) return;
    untracked(() => {
      const id = machine();
      if (shown() && id) recheck(id);
    });
  });
  return {
    shown,
    agents: () => catalogs.listedAgents(machine()),
    failed: () => catalogs.agentsFailed(machine()),
    /** Lists the machine's agents again: on a retry and while a self-check runs. */
    reload: () => void catalogs.fetchAgents(machine()!).catch(failed),
  };
}

/** What the card shows for the machine's agents: that reading them failed, that they load, that none is usable, or those installed or being checked. */
export function cardAgents(agents: readonly AgentInfo[] | null, failed: boolean): { state: "failed" | "loading" | "none" | "listed"; listed: readonly AgentInfo[] } {
  const listed = (agents ?? []).filter((a) => a.found || a.checking);
  return { state: failed ? "failed" : agents === null ? "loading" : listed.length ? "listed" : "none", listed };
}

/** Lists the agents again every CHECK_POLL_MS while one is being checked. */
export function pollChecks(listed: () => readonly AgentInfo[], reload: () => void): void {
  effect(() => {
    if (!listed().some((a) => a.checking)) return;
    const timer = setInterval(reload, CHECK_POLL_MS);
    cleanup(() => clearInterval(timer));
  });
}
