import { assertEquals } from "@std/assert";
import { type ECode, getCode } from "./codes/registry.ts";
import type { Diagnostic } from "./diagnostic.ts";
import { EXIT_CODE, sessionExitCode, validateExitCode } from "./exit-code.ts";

function diagnostic(code: ECode): Diagnostic {
  const definition = getCode(code);
  return {
    code,
    severity: definition.severity,
    category: definition.category,
    requestPath: "body",
    specPointer: "#",
    message: definition.title,
    attribution: { confidence: 1, reasoning: [] },
  };
}

const session = (
  requests: ECode[],
  startup: ECode[] = [],
  internalErrors = 0,
) => ({
  internalErrors,
  startup: startup.map(diagnostic),
  requests: requests.map(diagnostic),
});

const STRICT = { failOnAmbiguous: true, failOnWarnings: true };

Deno.test("serving: a clean session passes", () => {
  assertEquals(sessionExitCode(session([]), {}), EXIT_CODE.passed);
});

Deno.test("serving: an SDK issue in a request fails, whatever the flags", () => {
  // E3007 is sdk-issue; served or rejected alike.
  assertEquals(sessionExitCode(session(["E3007"]), {}), EXIT_CODE.issues);
  assertEquals(sessionExitCode(session(["E2001"]), {}), EXIT_CODE.issues);
});

Deno.test("serving: content notes and spec issues of a request do not fail it", () => {
  assertEquals(sessionExitCode(session(["E4003", "E4007"]), STRICT), 0);
});

Deno.test("serving: ambiguous diagnostics fail only with --fail-on-ambiguous", () => {
  // E3015 is ambiguous with severity info, so --fail-on-warnings does not
  // apply to it and the two flags can be told apart.
  const run = session(["E3015"]);
  assertEquals(sessionExitCode(run, {}), 0);
  assertEquals(sessionExitCode(run, { failOnWarnings: true }), 0);
  assertEquals(sessionExitCode(run, { failOnAmbiguous: true }), 1);
});

Deno.test("serving: warnings fail only with --fail-on-warnings, startup ones too", () => {
  // E5003 is ambiguous with severity warning; E1005 a startup warning.
  assertEquals(sessionExitCode(session(["E5003"]), {}), 0);
  assertEquals(
    sessionExitCode(session(["E5003"]), { failOnWarnings: true }),
    1,
  );
  const startup = session([], ["E1005"]);
  assertEquals(getCode("E1005").severity, "warning");
  assertEquals(sessionExitCode(startup, {}), 0);
  assertEquals(sessionExitCode(startup, { failOnWarnings: true }), 1);
  // A startup error is worse than a warning: it fails under the flag too,
  // and only under it, since it is the spec's and not the SDK's.
  assertEquals(sessionExitCode(session([], ["E1019"]), {}), 0);
  assertEquals(
    sessionExitCode(session([], ["E1019"]), { failOnWarnings: true }),
    1,
  );
});

Deno.test("serving: an internal error means the run failed (3), before anything else", () => {
  assertEquals(sessionExitCode(session([], [], 1), {}), EXIT_CODE.failed);
  assertEquals(sessionExitCode(session(["E3007"], [], 2), {}), 3);
});

Deno.test("validating: errors fail, warnings only with --fail-on-warnings, fatal is 3", () => {
  const analysis = (codes: ECode[], fatal = false) => ({
    fatal,
    diagnostics: codes.map(diagnostic),
  });
  assertEquals(validateExitCode(analysis([]), {}), EXIT_CODE.passed);
  assertEquals(validateExitCode(analysis(["E1024"]), STRICT), 0, "info");
  assertEquals(validateExitCode(analysis(["E1019"]), {}), EXIT_CODE.issues);
  assertEquals(validateExitCode(analysis(["E1005"]), {}), 0);
  assertEquals(
    validateExitCode(analysis(["E1005"]), { failOnWarnings: true }),
    1,
  );
  assertEquals(validateExitCode(analysis(["E1004"], true), {}), 3);
});
