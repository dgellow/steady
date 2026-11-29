/**
 * The exit code is how a CI job learns the outcome of a session: 0 when
 * nothing matched the fail criteria, 1 when something did.
 */

import { assertEquals } from "@std/assert";
import { computeExitCode } from "./lifecycle.ts";
import { DiagnosticCollector } from "../diagnostics/collector.ts";
import { type ECode, getCode } from "../codes/registry.ts";
import type { Diagnostic } from "../diagnostic.ts";
import type { ServerConfig } from "../types.ts";

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    quiet: true,
    logLevel: "summary",
    ...overrides,
  };
}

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

/** A collector that has seen one request with the given diagnostics. */
function sessionWith(...codes: ECode[]): DiagnosticCollector {
  const collector = new DiagnosticCollector();
  collector.addRuntimeDiagnostics(codes.map(diagnostic), "post", "/x", true);
  return collector;
}

// The rules are tested in src/exit-code.test.ts; these check what
// computeExitCode reads from the session.

Deno.test("computeExitCode: a clean session exits with 0", () => {
  assertEquals(computeExitCode(0, config(), new DiagnosticCollector()), 0);
});

Deno.test("computeExitCode: an internal error exits with 3", () => {
  assertEquals(computeExitCode(1, config(), new DiagnosticCollector()), 3);
});

Deno.test("computeExitCode: an SDK issue in a request exits with 1, served or not", () => {
  const served = new DiagnosticCollector();
  served.addRuntimeDiagnostics([diagnostic("E3007")], "post", "/x", false);
  assertEquals(computeExitCode(0, config(), served), 1);
});

Deno.test("computeExitCode: content notes never change the exit code", () => {
  const session = sessionWith("E4003", "E4007");
  assertEquals(
    computeExitCode(
      0,
      config({ failOnAmbiguous: true, failOnWarnings: true }),
      session,
    ),
    0,
  );
});

Deno.test("computeExitCode: startup warnings count under --fail-on-warnings", () => {
  const collector = new DiagnosticCollector();
  collector.setStaticDiagnostics([diagnostic("E1005")]);
  assertEquals(computeExitCode(0, config(), collector), 0);
  assertEquals(
    computeExitCode(0, config({ failOnWarnings: true }), collector),
    1,
  );
});
