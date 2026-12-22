import { computed } from "nsh";
import { t } from "nsh/i18n";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import { WeekView } from "../ui/kit";
import { ruleText, weekBlocks, type WeekBlock } from "./model";

/** WeekView takes the weekdays Sunday first; the app's names run Monday (1) to Sunday (7). */
const WEEKDAYS = [7, 1, 2, 3, 4, 5, 6] as const;

type Placed = WeekBlock & { machine: string };
/** Blocks of one day that overlap, drawn as one: WeekView stacks overlapping blocks over each other. */
type Cluster = { day: number; from: string; to: string; blocks: Placed[] };

/** The blocks in day and time order, those that overlap on a day joined into one cluster. */
function clusters(blocks: Placed[]): Cluster[] {
  const out: Cluster[] = [];
  for (const b of [...blocks].sort((x, y) => x.day - y.day || (x.from < y.from ? -1 : x.from > y.from ? 1 : 0))) {
    const last = out[out.length - 1];
    if (last && last.day === b.day && b.from < last.to) {
      last.blocks.push(b);
      if (b.to > last.to) last.to = b.to;
    } else out.push({ day: b.day, from: b.from, to: b.to, blocks: [b] });
  }
  return out;
}

/** The next seven days from today (PRD 自动化页): each planned run a block named by its automation and rule, overlapping ones one block naming them all; pressing one opens its first automation's row. Nothing while no run is planned. */
export function Week(props: { entries: () => readonly { machine: string; entry: AutomationEntry }[]; now: () => number; onSelect: (machine: string, id: string) => void }) {
  const shown = computed(() => clusters(props.entries().flatMap(({ machine, entry }) => weekBlocks([entry], props.now()).map((b) => ({ ...b, machine })))));
  const join = (parts: string[]) => [...new Set(parts)].join(t("automations.days.separator"));
  const planned = computed(() => shown().length > 0);
  const week = () => (
    <WeekView
      testID="automations-week"
      style={{ borderWidth: 0 }}
      label={t("automations.week")}
      now={t("automations.timeline.now")}
      weekdays={WEEKDAYS.map((d) => t(`automations.day.${d}`))}
      events={shown().map((c) => [String(c.day), c.from, c.to, join(c.blocks.map((b) => b.automation.name)), join(c.blocks.map((b) => ruleText(b.automation.rule)))])}
      onSelect={({ index }) => {
        const b = shown()[index]?.blocks[0];
        if (b) props.onSelect(b.machine, b.automation.id);
      }}
    />
  );
  return <>{planned() ? week() : null}</>;
}
