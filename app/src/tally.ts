import { expect } from "nsh/test";

/** Counts how often a property's cases reach each situation its title speaks of; `all` prints the counts and fails while one was never reached. `observed` is told after the assertions it goes with and comes only from what was read of the screen (`app.*`), what the tested code returned or calls a fake host or Core got, never from `rng`, the log or the step's own arguments. */
export function tally<K extends string>(...names: readonly K[]) {
  const seen = new Map<K, number>(names.map((name) => [name, 0]));
  return {
    saw: (name: K, observed: unknown) => void (observed && seen.set(name, seen.get(name)! + 1)),
    all: () => {
      console.info(`tally: ${[...seen].map(([name, n]) => `${name} ${n}`).join("; ")}`);
      expect([...seen].filter(([, n]) => n === 0).map(([name]) => name)).toEqual([]);
    },
  };
}
