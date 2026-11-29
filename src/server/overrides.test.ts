import { assertEquals } from "@std/assert";
import { describeProblem, readOverrides } from "./overrides.ts";

function read(headers: Record<string, string>) {
  return readOverrides(new Headers(headers));
}

Deno.test("no override headers: nothing overridden, no problem", () => {
  const { overrides, problems } = read({});
  assertEquals(Object.values(overrides).filter((v) => v !== undefined), []);
  assertEquals(problems, []);
});

Deno.test("each header sets its override", () => {
  const { overrides, problems } = read({
    "X-Steady-Reject-On-Error": "false",
    "X-Steady-Query-Array-Format": "comma",
    "X-Steady-Query-Object-Format": "brackets",
    "X-Steady-Form-Array-Format": "repeat",
    "X-Steady-Form-Object-Format": "dots",
    "X-Steady-Array-Min": "2",
    "X-Steady-Array-Max": "4",
    "X-Steady-Seed": "-1",
    "X-Steady-Stream-Count": "10",
    "X-Steady-Stream-Interval-Ms": "0",
  });
  assertEquals(problems, []);
  assertEquals(overrides, {
    rejectOnSdkError: false,
    queryArrayFormat: "comma",
    queryObjectFormat: "brackets",
    formArrayFormat: "repeat",
    formObjectFormat: "dots",
    arrayMin: 2,
    arrayMax: 4,
    seed: -1,
    streamCount: 10,
    streamInterval: 0,
  });
  const sized = read({ "X-Steady-Array-Size": "3", "X-Steady-Array-Min": "9" });
  assertEquals([sized.overrides.arrayMin, sized.overrides.arrayMax], [3, 3]);
});

Deno.test("a value Steady cannot use is a problem, and is not applied", () => {
  const { overrides, problems } = read({
    "X-Steady-Reject-On-Error": "yes",
    "X-Steady-Query-Array-Format": "csv",
    "X-Steady-Array-Size": "2x",
    "X-Steady-Seed": "1.5",
    "X-Steady-Stream-Count": "5000",
    "X-Steady-Stream-Interval-Ms": "-100",
  });
  assertEquals(overrides.rejectOnSdkError, undefined);
  assertEquals(overrides.queryArrayFormat, undefined);
  assertEquals(overrides.arrayMin, undefined);
  assertEquals(overrides.seed, undefined);
  assertEquals(overrides.streamCount, undefined);
  assertEquals(overrides.streamInterval, undefined);
  assertEquals(problems.map(describeProblem), [
    'X-Steady-Array-Size: "2x" is not a non-negative integer; the server\'s setting is used',
    'X-Steady-Reject-On-Error: "yes" is not true or false; the server\'s setting is used',
    'X-Steady-Query-Array-Format: "csv" is not one of auto, repeat, comma, space, pipe, brackets; the server\'s setting is used',
    'X-Steady-Seed: "1.5" is not an integer; the server\'s setting is used',
    'X-Steady-Stream-Count: "5000" is not an integer from 1 to 1000; the server\'s setting is used',
    'X-Steady-Stream-Interval-Ms: "-100" is not an integer from 0 to 10000; the server\'s setting is used',
  ]);
});

Deno.test("a minimum above the maximum is a problem, and neither is applied", () => {
  const { overrides, problems } = read({
    "X-Steady-Array-Min": "5",
    "X-Steady-Array-Max": "2",
  });
  assertEquals([overrides.arrayMin, overrides.arrayMax], [
    undefined,
    undefined,
  ]);
  assertEquals(problems.map(describeProblem), [
    'X-Steady-Array-Min: "5" is not at most X-Steady-Array-Max (2); the server\'s setting is used',
  ]);
});
