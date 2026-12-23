import { computed } from "nsh";
import { t } from "nsh/i18n";
import { Picker } from "../composer/Picker";
import type { Dirs } from "../protocol/Dirs";
import type { MachineSessions } from "../tree/model";
import { FolderPicker } from "./FolderPicker";
import { onlineMachines, pickMachine, usedDirectories } from "./model";

export type NewSessionProps = {
  machines: () => readonly MachineSessions[];
  machine: () => string | null;
  dir: () => string;
  online: () => boolean;
  busy: () => boolean;
  onMachine: (id: string) => void;
  onDir: (dir: string) => void;
  /** `dirs.list` on the chosen machine. */
  list: (path: string | null) => Promise<Dirs>;
  onRefreshMachines?: () => void;
};

/** A new session's machine button, shown once several machines are connected, and its folder button: the first items of the input card's row, wrapping with the rest. */
export function NewSession(props: NewSessionProps) {
  const online = computed(() => onlineMachines(props.machines()));
  const resolved = computed(() => pickMachine(props.machines(), props.machine()));
  const used = computed(() => usedDirectories(props.machines(), resolved()?.id ?? null), { equals: (a, b) => a.length === b.length && a.every((dir, i) => dir === b[i]) });
  const canEdit = () => props.online() && !props.busy() && resolved() !== null;
  const several = computed(() => props.machines().length > 1);

  const selectMachine = (id: string) => {
    if (id !== resolved()?.id) props.onMachine(id);
  };

  return [
    () =>
      several() ? (
        <Picker
          testID="new-machine"
          label={() => t("new.machine")}
          display={() => resolved()?.name ?? ""}
          empty={() => t("new.machine.none")}
          items={() => online().map((m) => ({ value: m.id, label: m.name }))}
          value={() => resolved()?.id ?? null}
          disabled={() => !props.online() || props.busy() || online().length === 0}
          onSelect={selectMachine}
          onOpen={props.onRefreshMachines}
        />
      ) : null,
    <FolderPicker
      testID="new-dir"
      placement="top"
      machine={() => resolved()?.id ?? null}
      used={used}
      value={props.dir}
      disabled={() => !canEdit()}
      list={props.list}
      onSelect={props.onDir}
    />,
  ];
}
