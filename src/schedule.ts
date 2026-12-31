/**
 * How often a watched source is read, and the loop that does it. Sources that
 * change often are read often; ones that fail are left alone for longer.
 */
import type { Source } from "./jobs/store.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type Activity = {
  /** New jobs per day over the last 60 days; null when not known yet. */
  perDay: number | null;
  /** Openings, or characters of a page. */
  count: number;
};

/** Time until the next read, in milliseconds. */
export function interval(
  source: Pick<Source, "priority" | "failures_in_row" | "health">,
  { perDay, count }: Activity,
): number {
  const base =
    source.priority === "high"
      ? 45 * MINUTE
      : perDay === null
        ? 8 * HOUR
        : perDay >= 0.5
          ? 3 * HOUR
          : perDay >= 1 / 14
            ? 8 * HOUR
            : count > 0 || perDay > 0
              ? DAY
              : 7 * DAY;
  // An odd result is looked at again soon, so it can be settled.
  if (source.health === "suspicious" && source.failures_in_row <= 2) return Math.min(base, HOUR);
  return source.failures_in_row
    ? Math.max(base, Math.min(HOUR * 2 ** (source.failures_in_row - 1), 2 * DAY))
    : base;
}

const LEASE = 5 * MINUTE;
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: { claimDue(limit: number, leaseMs: number): Source[] },
    private readonly read: (source: Source) => Promise<unknown>,
  ) {}

  start(everyMs = MINUTE): void {
    const loop = () => {
      this.busy = this.tick()
        .catch((error) => console.error("The scheduler skipped a turn:", error))
        .finally(() => {
          if (this.timer) this.timer = setTimeout(loop, everyMs).unref();
        });
    };
    this.timer = setTimeout(loop, 1000).unref();
  }

  /** Reads the sources that are due. Returns how many it read. */
  async tick(): Promise<number> {
    const due = this.store.claimDue(4, LEASE);
    // A failure is recorded with its source and never stops the others.
    await Promise.allSettled(due.map((source) => this.read(source)));
    return due.length;
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.race([this.busy, new Promise((done) => setTimeout(done, 3000).unref())]);
  }
}
