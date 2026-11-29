import { assertEquals } from "@std/assert";
import fc from "fast-check";
import { jsonEqual, jsonKey } from "./json-equal.ts";

Deno.test("jsonEqual: equal values of every JSON type", () => {
  const pairs: [unknown, unknown][] = [
    [null, null],
    [true, true],
    ["a", "a"],
    [1, 1.0],
    [0, -0],
    [[1, [2]], [1, [2]]],
    [{ a: 1, b: { c: [] } }, { b: { c: [] }, a: 1 }],
  ];
  for (const [a, b] of pairs) {
    assertEquals(jsonEqual(a, b), true, JSON.stringify([a, b]));
  }
});

Deno.test("jsonEqual: different values", () => {
  const pairs: [unknown, unknown][] = [
    [null, false],
    [0, false],
    ["1", 1],
    [[1, 2], [2, 1]],
    [[1], [1, 1]],
    [{ a: 1 }, { a: 1, b: 2 }],
    [{ a: undefined }, {}],
    [{}, []],
  ];
  for (const [a, b] of pairs) {
    assertEquals(jsonEqual(a, b), false, JSON.stringify([a, b]));
    assertEquals(jsonEqual(b, a), false, JSON.stringify([b, a]));
  }
});

Deno.test("jsonEqual: member names are own names, never inherited ones", () => {
  const withNames = JSON.parse('{"constructor":1,"toString":2}');
  assertEquals(jsonEqual(withNames, { valueOf: 1, hasOwnProperty: 2 }), false);
  assertEquals(jsonEqual({ constructor: 1 }, { constructor: 1 }), true);
});

Deno.test("jsonEqual and jsonKey agree on every pair of JSON values", () => {
  fc.assert(
    fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
      assertEquals(jsonEqual(a, b), jsonKey(a) === jsonKey(b));
    }),
    { seed: 20261129, numRuns: 2000 },
  );
  fc.assert(
    fc.property(fc.jsonValue(), (a) => {
      const copy = structuredClone(a);
      assertEquals(jsonEqual(a, copy), true);
      assertEquals(jsonKey(a), jsonKey(copy));
    }),
    { seed: 20261129, numRuns: 2000 },
  );
});

Deno.test("jsonKey: member order does not matter, values do", () => {
  assertEquals(jsonKey({ a: 1, b: 2 }), jsonKey({ b: 2, a: 1 }));
  assertEquals(jsonKey({ a: 1 }) === jsonKey({ a: 2 }), false);
  assertEquals(jsonKey(["a,b"]) === jsonKey(["a", "b"]), false);
});
