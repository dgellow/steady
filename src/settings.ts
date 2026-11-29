/**
 * How a written setting is read, for the command line (`src/cli/args.ts`)
 * and for the per-request `X-Steady-*` headers (`src/server/overrides.ts`):
 * one reading for both, so a value one accepts, the other accepts.
 */

/** Bounds of an integer setting; absent means unbounded on that side. */
export interface Bounds {
  min?: number;
  max?: number;
}

/** The bounds of each integer setting. */
export const SETTING_BOUNDS = {
  port: { min: 0, max: 65535 },
  arraySize: { min: 0 },
  /** -1 asks for a random seed. */
  seed: {},
  streamCount: { min: 1, max: 1000 },
  streamInterval: { min: 0, max: 10000 },
} as const satisfies Record<string, Bounds>;

export type Reading<T> =
  | { ok: true; value: T }
  | { ok: false; expected: string };

/** "an integer from 0 to 65535", "a non-negative integer", ... */
export function describeBounds({ min, max }: Bounds): string {
  if (min !== undefined && max !== undefined) {
    return `an integer from ${min} to ${max}`;
  }
  if (min === 0) return "a non-negative integer";
  if (min !== undefined) return `an integer of at least ${min}`;
  if (max !== undefined) return `an integer of at most ${max}`;
  return "an integer";
}

/** An integer within `bounds`, written in decimal and nothing else. */
export function readInteger(text: string, bounds: Bounds): Reading<number> {
  const n = /^-?\d+$/.test(text) ? Number(text) : NaN;
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } =
    bounds;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return { ok: false, expected: describeBounds(bounds) };
  }
  return { ok: true, value: n };
}

/** `true` or `false`, as written. */
export function readBoolean(text: string): Reading<boolean> {
  if (text === "true") return { ok: true, value: true };
  if (text === "false") return { ok: true, value: false };
  return { ok: false, expected: "true or false" };
}
