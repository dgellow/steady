/**
 * What the exit code of a steady process says (docs/diagnostics-spec.md,
 * section 6.4, and the README).
 *
 * - 0: passed.
 * - 1: issues found. Serving: an SDK issue in a request, whether it was
 *   rejected or served. Validating: a spec diagnostic of severity error.
 *   With `--fail-on-ambiguous` also an ambiguous diagnostic, with
 *   `--fail-on-warnings` also a warning, at startup or in a request.
 * - 2: the command line is wrong (an unknown flag, an invalid value).
 * - 3: Steady itself failed: the spec cannot be loaded, or Steady answered
 *   a request with an internal error, so the run's results are not
 *   reliable.
 *
 * A response the spec defines with status 400 or more is a mocked
 * response, not a failure, and does not count.
 */

import type { Diagnostic } from "./diagnostic.ts";

export const EXIT_CODE = {
  passed: 0,
  issues: 1,
  usage: 2,
  failed: 3,
} as const;

/** The flags that make more diagnostics fail a run. */
export interface FailCriteria {
  failOnAmbiguous?: boolean;
  failOnWarnings?: boolean;
}

/** Whether a diagnostic fails the run under the `--fail-on-*` flags. */
export function failsStrictCriteria(
  diagnostic: Diagnostic,
  criteria: FailCriteria,
): boolean {
  if (
    criteria.failOnAmbiguous === true && diagnostic.category === "ambiguous"
  ) {
    return true;
  }
  return criteria.failOnWarnings === true &&
    (diagnostic.severity === "warning" || diagnostic.severity === "error");
}

/** The exit code of a serving session. */
export function sessionExitCode(
  session: {
    internalErrors: number;
    startup: readonly Diagnostic[];
    requests: readonly Diagnostic[];
  },
  criteria: FailCriteria,
): number {
  if (session.internalErrors > 0) return EXIT_CODE.failed;
  if (session.requests.some((d) => d.category === "sdk-issue")) {
    return EXIT_CODE.issues;
  }
  const all = [...session.startup, ...session.requests];
  return all.some((d) => failsStrictCriteria(d, criteria))
    ? EXIT_CODE.issues
    : EXIT_CODE.passed;
}

/** The exit code of `steady validate`, for a spec that could be loaded. */
export function validateExitCode(
  analysis: { fatal: boolean; diagnostics: readonly Diagnostic[] },
  criteria: FailCriteria,
): number {
  if (analysis.fatal) return EXIT_CODE.failed;
  const fails = analysis.diagnostics.some((d) =>
    d.severity === "error" || failsStrictCriteria(d, criteria)
  );
  return fails ? EXIT_CODE.issues : EXIT_CODE.passed;
}
