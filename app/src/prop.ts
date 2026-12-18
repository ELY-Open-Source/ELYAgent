/** Seeded random draws for property tests (mulberry32): the same seed gives the same case on every machine. */
export class Rng {
  constructor(private state: number) {}

  /** A float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** An integer in [lo, hi]. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  bool(): boolean {
    return this.next() < 0.5;
  }

  pick<T>(items: readonly T[]): T {
    if (!items.length) throw new Error("prop: pick from an empty list");
    return items[this.int(0, items.length - 1)];
  }
}

/** Runs `body` on `cases` seeded cases one after another; a failure names its seed and the steps it logged. */
export async function forAll(cases: number, body: (rng: Rng, log: string[]) => void | Promise<void>): Promise<void> {
  for (let seed = 1; seed <= cases; seed++) {
    const log: string[] = [];
    try {
      await body(new Rng(seed), log);
    } catch (e) {
      throw new Error(`property failed for seed ${seed} after [${log.join(", ")}]: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
