import { computed, signal } from "nsh";
import { t } from "nsh/i18n";
import type { Core } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Draft } from "../session/draft";
import { pickMachine, usedDirectories } from "../session/model";
import { ThreadHeader } from "../session/ThreadHeader";
import { configurable, IconKey } from "../settings/controls";
import type { MachineSessions } from "../tree/model";
import { AutomationsPage, type AutomationsPageProps } from "./AutomationsPage";
import { isRun } from "./model";

export type AutomationsDeps = {
  machines: () => readonly MachineSessions[];
  coreFor: (machine: string | null | undefined) => Core | null;
  draft: () => Draft;
  listedAgents: (machine: string) => readonly AgentInfo[] | null;
  agentsMissing: (machine: string) => boolean;
  fetchAgents: (machine: string) => Promise<unknown>;
  openRun: (machine: string, session: string) => void;
  mutes?: AutomationsPageProps["mutes"];
};

const NONE: readonly AutomationEntry[] = [];

/** The automations page in the main column (PRD 自动化页) and what the sidebar reads of it. */
export function createAutomations(deps: AutomationsDeps) {
  const open = signal(false);
  /** The machine a new automation is being written for, fixed when New is pressed. */
  const creating = signal<string | null>(null);
  const entries = (machine: string) => deps.coreFor(machine)?.automations() ?? NONE;
  const home = computed(() => pickMachine(deps.machines(), deps.draft().machine)?.id ?? null);
  const core = (machine: string) => {
    const found = deps.coreFor(machine);
    if (!found) throw new Error(`machine ${machine} offline`);
    return found;
  };

  /** The machines the page lists: those with automations, and online ones with a failed list or a paused scheduler. With none, the page is one line with the New key, which the title then leaves out. */
  const listed = computed(() => deps.machines().filter(({ machine: { id, online } }) => entries(id).length > 0 || (online && Boolean(deps.coreFor(id)?.automationsError() ?? deps.coreFor(id)?.automationsHalted()))));
  const onNew = () => (home() && configurable ? () => creating.set(home()) : null);

  /** The page's title; on phones `onBack` returns to the sessions list. */
  const header = (onBack?: () => void) => (
    <ThreadHeader
      transitionKey={() => "automations"}
      draft={() => false}
      title={() => t("automations.title")}
      folder={() => null}
      parentTitle={() => null}
      showBack={() => onBack !== undefined}
      focusOnMount={onBack !== undefined}
      onBack={onBack}
      trailing={() => (onNew() && listed().length > 0 ? <IconKey testID="automations-new" glyph="plus" label={t("automations.new")} onPress={() => onNew()?.()} /> : null)}
    />
  );

  const page = () => (
    <AutomationsPage
      machines={deps.machines}
      entries={entries}
      failure={(machine) => deps.coreFor(machine)?.automationsError() ?? null}
      halted={(machine) => deps.coreFor(machine)?.automationsHalted() ?? null}
      creating={creating}
      listed={listed}
      onNew={onNew}
      agents={(machine) => (deps.agentsMissing(machine) ? [] : (deps.listedAgents(machine) ?? []))}
      agentsMissing={deps.agentsMissing}
      loadAgents={(machine) => void deps.fetchAgents(machine).catch((e: unknown) => console.error(`automations: agents.list on ${machine} failed: ${e}`))}
      fresh={(machine) => {
        const d = deps.draft();
        const mine = d.owner === machine;
        return {
          dir: (mine && d.dir) || usedDirectories(deps.machines(), machine)[0] || "",
          agent: mine ? d.agent : null,
          model: mine ? d.model : null,
          permission: "auto",
        };
      }}
      list={async (machine, path) => core(machine).call("dirs.list", { path })}
      save={async (machine, a) => core(machine).call("automations.save", a)}
      run={async (machine, id) => core(machine).call("automations.run", { id })}
      remove={async (machine, id) => core(machine).call("automations.delete", { id })}
      openRun={deps.openRun}
      mutes={deps.mutes}
    />
  );

  const show = (on: boolean) => {
    open.set(on);
    if (!on) creating.set(null);
    else if (configurable) {
      const id = home();
      if (id) void deps.fetchAgents(id).catch((e: unknown) => console.error(`automations: agents.list on ${id} failed: ${e}`));
    }
  };

  return {
    open,
    show,
    /** Closes a new automation being written for a machine that left. */
    dropMachine: (machine: string) => void (creating() === machine && creating.set(null)),
    header,
    page,
    /** How many automations the machines hold. */
    count: () => deps.machines().reduce((n, m) => n + entries(m.machine.id).length, 0),
    /** Whether the machine's session is a run of one of its automations; runs stay out of folder groups. */
    isRun: (machine: string, s: Parameters<typeof isRun>[0]) => isRun(s, entries(machine), deps.coreFor(machine)?.automationsError() != null),
  };
}
