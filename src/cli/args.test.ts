/**
 * The command line as `readCommandLine` reads it: each flag in its effect
 * on the options, each kind of invalid input as an error that names it.
 */

import { assertEquals } from "@std/assert";
import {
  type Command,
  type CommandLine,
  readCommandLine,
  type ServeOptions,
} from "./args.ts";

const ENV = { ci: false };

function serve(argv: string[], env = ENV): ServeOptions {
  const read = readCommandLine(argv, env);
  if (!read.ok) throw new Error(read.errors.join("\n"));
  if (read.command.kind !== "serve") {
    throw new Error(`expected serve, got ${read.command.kind}`);
  }
  return read.command.options;
}

function command(argv: string[]): Command {
  const read = readCommandLine(argv, ENV);
  if (!read.ok) throw new Error(read.errors.join("\n"));
  return read.command;
}

function errors(argv: string[]): string[] {
  const read: CommandLine = readCommandLine(argv, ENV);
  return read.ok ? [] : read.errors;
}

Deno.test("defaults", () => {
  assertEquals(serve(["spec.yaml"]), {
    logLevel: "summary",
    logFormat: "text",
    logBodies: false,
    quiet: false,
    rejectOnSdkError: true,
    portOverride: undefined,
    host: undefined,
    failOnAmbiguous: false,
    failOnWarnings: false,
    validator: {
      queryArrayFormat: undefined,
      queryObjectFormat: undefined,
      formArrayFormat: undefined,
      formObjectFormat: undefined,
    },
    generator: { arrayMin: undefined, arrayMax: undefined, seed: undefined },
    streaming: { count: undefined, interval: undefined },
  });
  assertEquals(command(["spec.yaml"]), {
    kind: "serve",
    specPath: "spec.yaml",
    autoReload: false,
    options: serve(["spec.yaml"]),
  });
});

Deno.test("each flag sets its option", () => {
  const cases: [string[], (o: ServeOptions) => unknown, unknown][] = [
    [["--port", "4010"], (o) => o.portOverride, 4010],
    [["-p", "4010"], (o) => o.portOverride, 4010],
    [["--port=0"], (o) => o.portOverride, 0],
    [["--host", "0.0.0.0"], (o) => o.host, "0.0.0.0"],
    [["--log-level", "details"], (o) => o.logLevel, "details"],
    [["-v", "full"], (o) => o.logLevel, "full"],
    [["--verbose", "debug"], (o) => o.logLevel, "full"],
    [["--log-format", "json"], (o) => o.logFormat, "json"],
    [["--log-bodies"], (o) => o.logBodies, true],
    [["-q"], (o) => o.quiet, true],
    [["--quiet"], (o) => o.quiet, true],
    [["--reject-on-sdk-error=false"], (o) => o.rejectOnSdkError, false],
    [["--fail-on-ambiguous"], (o) => o.failOnAmbiguous, true],
    [["--fail-on-warnings"], (o) => o.failOnWarnings, true],
    [
      ["--validator-query-array-format", "comma"],
      (o) => o.validator.queryArrayFormat,
      "comma",
    ],
    [
      ["--validator-query-object-format=brackets"],
      (o) => o.validator.queryObjectFormat,
      "brackets",
    ],
    [
      ["--validator-form-array-format", "repeat"],
      (o) => o.validator.formArrayFormat,
      "repeat",
    ],
    [
      ["--validator-form-object-format", "dots"],
      (o) => o.validator.formObjectFormat,
      "dots",
    ],
    [["--generator-array-size", "3"], (o) => o.generator, {
      arrayMin: 3,
      arrayMax: 3,
      seed: undefined,
    }],
    [
      ["--generator-array-min", "2", "--generator-array-max", "4"],
      (o) => o.generator,
      { arrayMin: 2, arrayMax: 4, seed: undefined },
    ],
    [["--generator-seed", "42"], (o) => o.generator.seed, 42],
    [["--generator-seed=-1"], (o) => o.generator.seed, -1],
    [["--stream-count", "7"], (o) => o.streaming.count, 7],
    [["--stream-interval", "0"], (o) => o.streaming.interval, 0],
  ];
  for (const [flags, read, expected] of cases) {
    assertEquals(
      read(serve([...flags, "spec.yaml"])),
      expected,
      flags.join(" "),
    );
  }
  assertEquals(command(["-r", "spec.yaml"]), {
    kind: "serve",
    specPath: "spec.yaml",
    autoReload: true,
    options: serve(["spec.yaml"]),
  });
});

Deno.test("CI=true makes ci the default log format, an explicit one wins", () => {
  assertEquals(serve(["spec.yaml"], { ci: true }).logFormat, "ci");
  assertEquals(
    serve(["--log-format", "text", "spec.yaml"], { ci: true }).logFormat,
    "text",
  );
});

Deno.test("commands", () => {
  assertEquals(command([]), { kind: "help" });
  assertEquals(command(["-h"]), { kind: "help" });
  assertEquals(command(["--help", "spec.yaml"]), { kind: "help" });
  assertEquals(command(["--version"]), { kind: "version" });
  assertEquals(command(["validate", "a.yaml"]), {
    kind: "validate",
    args: ["a.yaml"],
    criteria: { failOnAmbiguous: false, failOnWarnings: false },
  });
  assertEquals(command(["validate", "--fail-on-warnings", "a.yaml"]), {
    kind: "validate",
    args: ["a.yaml"],
    criteria: { failOnAmbiguous: false, failOnWarnings: true },
  });
  assertEquals(command(["explain", "E3009"]), {
    kind: "explain",
    args: ["E3009"],
  });
  const noColor = readCommandLine(["--no-color", "spec.yaml"], ENV);
  assertEquals(noColor.noColor, true);
});

Deno.test("an unknown flag is an error that names it and the nearest one", () => {
  assertEquals(errors(["--reject-on-sdk-eror=false", "spec.yaml"]), [
    "Unknown option --reject-on-sdk-eror. Did you mean --reject-on-sdk-error?",
  ]);
  assertEquals(errors(["--prot", "1", "spec.yaml"]), [
    "Unknown option --prot. Did you mean --port?",
  ]);
  assertEquals(errors(["-i", "spec.yaml"]), [
    "Unknown option -i. See steady --help",
  ]);
  assertEquals(errors(["--interactive", "spec.yaml"]), [
    "Unknown option --interactive. See steady --help",
  ]);
  assertEquals(errors(["--validator-strict-oneof", "spec.yaml"]), [
    "Unknown option --validator-strict-oneof. See steady --help",
  ]);
  assertEquals(
    errors(["validate", "--strict", "a.yaml"]),
    ["Unknown option --strict. See steady --help"],
    "also before a subcommand's arguments",
  );
});

Deno.test("an invalid value is an error that names the flag", () => {
  assertEquals(errors(["--port", "abc", "spec.yaml"]), [
    'Invalid --port: "abc". Expected an integer from 0 to 65535',
  ]);
  assertEquals(errors(["--port", "70000", "spec.yaml"]), [
    'Invalid --port: "70000". Expected an integer from 0 to 65535',
  ]);
  assertEquals(errors(["--generator-array-size", "2x", "spec.yaml"]), [
    'Invalid --generator-array-size: "2x". Expected a non-negative integer',
  ]);
  assertEquals(errors(["--generator-seed", "1.5", "spec.yaml"]), [
    'Invalid --generator-seed: "1.5". Expected an integer',
  ]);
  assertEquals(errors(["--stream-count", "0", "spec.yaml"]), [
    'Invalid --stream-count: "0". Expected an integer from 1 to 1000',
  ]);
  assertEquals(errors(["--log-level", "loud", "spec.yaml"]), [
    'Invalid --log-level: "loud". Valid values: summary, details, full',
  ]);
  assertEquals(errors(["--log-format", "xml", "spec.yaml"]), [
    'Invalid --log-format: "xml". Valid values: text, json, ci',
  ]);
  assertEquals(
    errors(["--validator-query-array-format", "csv", "spec.yaml"]),
    [
      'Invalid --validator-query-array-format: "csv". Valid values: auto, repeat, comma, space, pipe, brackets',
    ],
  );
  assertEquals(
    errors([
      "--generator-array-min",
      "5",
      "--generator-array-max",
      "2",
      "spec.yaml",
    ]),
    ["--generator-array-min (5) is greater than --generator-array-max (2)"],
  );
  assertEquals(errors(["spec.yaml", "--port"]), [
    "--port needs a value: an integer from 0 to 65535",
  ]);
  assertEquals(errors(["a.yaml", "b.yaml"]), [
    'Unexpected argument "b.yaml": steady serves one spec. Usage: steady [options] <openapi-spec>',
  ]);
});

Deno.test("every error is reported, not only the first", () => {
  assertEquals(errors(["--prot", "1", "--port", "x", "spec.yaml"]), [
    "Unknown option --prot. Did you mean --port?",
    'Invalid --port: "x". Expected an integer from 0 to 65535',
  ]);
});
