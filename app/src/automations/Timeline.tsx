import { computed, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { hairline } from "../settings/controls";
import { space, type } from "../ui/tokens";
import { clock } from "./model";

type Planned = { at: number; name: string };

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Ticks closer than a quarter hour share one. */
const SLOTS = 96;
const TRACK = 24;
/** The now line's own column, left of the ticks, so no tick sits under it. */
const NOW = 2;
const MARKS = [6, 12, 18] as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight } as const;
const pct = (share: number) => `${share * 100}%` as const;

/** The next 24 hours (PRD 自动化页): now is the line at the left edge, each planned run a tick that names its runs on hover. */
export function Timeline(props: { runs: () => readonly Planned[]; now: () => number }) {
  const slots = computed(() => {
    const out = new Map<number, Planned[]>();
    for (const run of props.runs()) {
      const slot = Math.min(SLOTS - 1, Math.floor(((run.at - props.now()) / DAY) * SLOTS));
      out.set(slot, [...(out.get(slot) ?? []), run]);
    }
    return [...out].map(([slot, runs]) => ({ slot, runs }));
  });
  const empty = computed(() => slots().length === 0);
  const tip = (runs: readonly Planned[]) => runs.map((r) => t("automations.timeline.run", { name: r.name, time: clock(r.at) })).join("\n");
  return (
    <View testID="automations-timeline" accessibilityLabel={t("automations.timeline")} style={{ gap: space(1) }}>
      <View style={{ height: TRACK, flexDirection: "row", gap: space(1) }}>
        <View testID="timeline-now" class="bg-accent" style={{ width: NOW }} />
        <View testID="timeline-track" style={{ flex: 1 }}>
          <View style={{ position: "absolute", left: 0, right: 0, top: TRACK / 2, height: 1, backgroundColor: hairline() }} />
          <Each of={slots()} key={(s) => s.slot}>
            {(s) => (
              <View
                testID={`timeline-tick:${s().slot}`}
                accessibilityLabel={tip(s().runs)}
                tooltip={tip(s().runs)}
                style={{ position: "absolute", top: 0, bottom: 0, left: pct(s().slot / SLOTS), width: pct(1 / SLOTS), alignItems: "center" }}
              >
                <View class="bg-muted-foreground" style={{ width: 1, height: TRACK - space(2), marginTop: space(1) }} />
              </View>
            )}
          </Each>
        </View>
      </View>
      <View style={{ height: small.lineHeight }}>
        <Text class="text-accent" style={{ ...small, position: "absolute", left: 0 }}>
          {t("automations.timeline.now")}
        </Text>
        <View style={{ position: "absolute", left: NOW + space(1), right: 0, top: 0, bottom: 0 }}>
          {MARKS.map((h) => (
            <Text class="text-muted-foreground" style={{ ...small, position: "absolute", left: pct(h / 24), width: space(10), marginLeft: -space(5), textAlign: "center" }}>
              {clock(props.now() + h * HOUR)}
            </Text>
          ))}
        </View>
      </View>
      {empty() ? (
        <Text testID="automations-timeline-empty" class="text-muted-foreground" style={small}>
          {t("automations.timeline.empty")}
        </Text>
      ) : null}
    </View>
  );
}
