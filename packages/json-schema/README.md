# JSON Schema Processor

JSON Schema 2020-12 processor for OpenAPI validation.

## Status

- JSON Schema 2020-12 compliance is measured by `test-suite.test.ts` against the
  official JSON Schema Test Suite (the `test-suite` submodule). The pass count
  and every failing case are in `__snapshots__/test-suite.test.ts.snap`.
- `deno task test:suite` prints the same result with details per failing case.
- Not evaluated, by design: regular expressions from the schema (`pattern`,
  `patternProperties`) and conditional schemas (`if`/`then`/`else`,
  `dependentSchemas`). See `REGEX_KEYWORDS` and `CONDITIONAL_KEYWORDS` in
  `tree-validator.ts`.
- Where a keyword that is not evaluated applies, `unevaluatedProperties` and
  `unevaluatedItems` count every property and item as evaluated (`Evaluation` in
  `tree-validator.ts`).
- Not validated yet: `$dynamicRef`. A `$ref` to another document is not
  followed: Steady reads one document.

## Dependencies

- `@steady/json-pointer`
