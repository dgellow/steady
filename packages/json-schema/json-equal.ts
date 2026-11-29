/**
 * Equality of JSON values, as JSON Schema defines it (2020-12 Core, section
 * 4.2.2): two values are equal when both are null, both are the same
 * boolean or string, both are numbers that are mathematically equal, both
 * are arrays with equal items in the same order, or both are objects with
 * the same member names and equal values for each. Member order does not
 * matter, and only own members count.
 *
 * `enum`, `const`, `uniqueItems`, discriminator values and the startup
 * checks of these keywords all compare with this, so they agree.
 *
 * Both functions use an explicit stack: request values can be nested more
 * deeply than the call stack allows.
 */

import { isPlainObject } from "@steady/json-pointer";

/** Whether `a` and `b` are equal JSON values. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  const pending: [unknown, unknown][] = [[a, b]];
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [x, y] = pair;
    if (x === y) continue;
    if (Array.isArray(x)) {
      if (!Array.isArray(y) || x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) pending.push([x[i], y[i]]);
      continue;
    }
    if (isPlainObject(x)) {
      if (!isPlainObject(y)) return false;
      const keys = Object.keys(x);
      if (keys.length !== Object.keys(y).length) return false;
      for (const key of keys) {
        if (!Object.hasOwn(y, key)) return false;
        pending.push([x[key], y[key]]);
      }
      continue;
    }
    // Different primitives, or a primitive against a container. Numbers
    // that are mathematically equal (0 and -0) were equal above.
    return false;
  }
  return true;
}

/**
 * A string that is the same for two values exactly when `jsonEqual` says
 * they are equal: members sorted by name, numbers written as JSON writes
 * them. For sets of JSON values (`uniqueItems`, enum intersections).
 */
export function jsonKey(value: unknown): string {
  let out = "";
  // Either a value to write, or text to append once the values before it
  // have been written.
  const pending: ({ value: unknown } | { text: string })[] = [{ value }];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if ("text" in item) {
      out += item.text;
      continue;
    }
    const v = item.value;
    if (Array.isArray(v)) {
      out += "[";
      pending.push({ text: "]" });
      for (let i = v.length - 1; i >= 0; i--) {
        pending.push({ value: v[i] });
        if (i > 0) pending.push({ text: "," });
      }
      continue;
    }
    if (isPlainObject(v)) {
      out += "{";
      pending.push({ text: "}" });
      const keys = Object.keys(v).sort();
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        if (key === undefined) continue;
        pending.push({ value: v[key] });
        pending.push({ text: `${JSON.stringify(key)}:` });
        if (i > 0) pending.push({ text: "," });
      }
      continue;
    }
    // A JSON primitive. JSON.stringify writes 1.0 as 1 and -0 as 0, like
    // jsonEqual compares them. Anything else (undefined) gets a token no
    // JSON value has.
    out += v === undefined ? "u" : JSON.stringify(v);
  }
  return out;
}
