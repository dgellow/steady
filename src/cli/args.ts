/**
 * The command line, read once into what it asks for.
 *
 * Every flag is checked here, at the boundary: an unknown flag, a value of
 * the wrong kind or out of range, a flag that needs a value and has none,
 * is an error that names the flag (CLAUDE.md rule 5: invalid input is an
 * error, not a silent pass). The rest of the CLI receives `ServeOptions`
 * and never reads the raw arguments again.
 */

import { parseArgs } from "@std/cli/parse-args";
import { closestString } from "@std/text/closest-string";
import { levenshteinDistance } from "@std/text/levenshtein-distance";
import type { LogLevel } from "../logging/mod.ts";
import {
  isValidArrayFormat,
  isValidObjectFormat,
  type QueryArrayFormat,
  type QueryObjectFormat,
  type StreamingConfig,
  VALID_ARRAY_FORMATS,
  VALID_OBJECT_FORMATS,
} from "../types.ts";

export type LogFormat = "text" | "json" | "ci";

/** What `steady <spec>` serves with. */
export interface ServeOptions {
  logLevel: LogLevel;
  logFormat: LogFormat;
  logBodies: boolean;
  quiet: boolean;
  rejectOnSdkError: boolean;
  portOverride?: number;
  host?: string;
  failOnAmbiguous: boolean;
  failOnWarnings: boolean;
  validator: {
    queryArrayFormat?: QueryArrayFormat;
    queryObjectFormat?: QueryObjectFormat;
    formArrayFormat?: QueryArrayFormat;
    formObjectFormat?: QueryObjectFormat;
  };
  generator: {
    arrayMin?: number;
    arrayMax?: number;
    seed?: number;
  };
  streaming: StreamingConfig;
}

export type Command =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "validate"; args: string[] }
  | { kind: "explain"; args: string[] }
  | {
    kind: "serve";
    specPath: string;
    autoReload: boolean;
    options: ServeOptions;
  };

export type CommandLine =
  | { ok: true; command: Command; noColor: boolean }
  | { ok: false; errors: string[]; noColor: boolean };

/** The environment the command line is read in. */
export interface CommandLineEnvironment {
  /** `CI=true`: the log format defaults to `ci`. */
  ci: boolean;
}

const BOOLEAN_FLAGS = [
  "help",
  "version",
  "auto-reload",
  "log-bodies",
  "quiet",
  "reject-on-sdk-error",
  "no-color",
  "fail-on-ambiguous",
  "fail-on-warnings",
] as const;

const STRING_FLAGS = [
  "port",
  "host",
  "log-level",
  "log-format",
  "validator-query-array-format",
  "validator-query-object-format",
  "validator-form-array-format",
  "validator-form-object-format",
  "generator-array-size",
  "generator-array-min",
  "generator-array-max",
  "generator-seed",
  "stream-count",
  "stream-interval",
] as const;

const ALIASES = {
  h: "help",
  r: "auto-reload",
  p: "port",
  q: "quiet",
  v: "log-level",
  verbose: "log-level",
} as const;

const LOG_LEVELS: readonly LogLevel[] = ["summary", "details", "full"];
const LOG_FORMATS: readonly LogFormat[] = ["text", "json", "ci"];

/** The long options a user can write: `--port`, `--verbose`. */
export const LONG_FLAGS: readonly string[] = [
  ...BOOLEAN_FLAGS,
  ...STRING_FLAGS,
  ...Object.keys(ALIASES).filter((alias) => alias.length > 1),
].map((flag) => `--${flag}`);

/** Read `argv` (the arguments after the program name). */
export function readCommandLine(
  argv: readonly string[],
  env: CommandLineEnvironment,
): CommandLine {
  const errors: string[] = [];
  const args = parseArgs([...argv], {
    boolean: BOOLEAN_FLAGS,
    string: STRING_FLAGS,
    alias: ALIASES,
    default: { "reject-on-sdk-error": true },
    unknown: (arg, key) => {
      // Called for positional arguments too, without a key.
      if (key === undefined) return true;
      errors.push(unknownFlag(arg));
      return false;
    },
  });
  const noColor = args["no-color"];
  const fail = (): CommandLine => ({ ok: false, errors, noColor });

  if (args.version) return done({ kind: "version" });
  if (args.help || args._.length === 0) return done({ kind: "help" });

  const [first, ...rest] = args._.map(String);
  if (first === "validate") return done({ kind: "validate", args: rest });
  if (first === "explain") return done({ kind: "explain", args: rest });
  if (first === undefined) return done({ kind: "help" });
  if (rest.length > 0) {
    errors.push(
      `Unexpected argument ${
        JSON.stringify(rest[0])
      }: steady serves one spec. Usage: steady [options] <openapi-spec>`,
    );
  }

  // "debug" is an undocumented alias of "full".
  const level = args["log-level"] === "debug" ? "full" : args["log-level"];
  const logLevel = oneOf("--log-level", level, LOG_LEVELS, errors) ??
    "summary";
  const logFormat = oneOf(
    "--log-format",
    args["log-format"] ?? (env.ci ? "ci" : undefined),
    LOG_FORMATS,
    errors,
  ) ?? "text";

  const queryArrayFormat = format(
    "--validator-query-array-format",
    args["validator-query-array-format"],
    isValidArrayFormat,
    VALID_ARRAY_FORMATS,
    errors,
  );
  const queryObjectFormat = format(
    "--validator-query-object-format",
    args["validator-query-object-format"],
    isValidObjectFormat,
    VALID_OBJECT_FORMATS,
    errors,
  );
  const formArrayFormat = format(
    "--validator-form-array-format",
    args["validator-form-array-format"],
    isValidArrayFormat,
    VALID_ARRAY_FORMATS,
    errors,
  );
  const formObjectFormat = format(
    "--validator-form-object-format",
    args["validator-form-object-format"],
    isValidObjectFormat,
    VALID_OBJECT_FORMATS,
    errors,
  );

  const port = integer("--port", args.port, { min: 0, max: 65535 }, errors);
  const host = args.host;
  if (host !== undefined && host === "") {
    errors.push("--host needs a value: a host name or address");
  }
  const arraySize = integer(
    "--generator-array-size",
    args["generator-array-size"],
    { min: 0 },
    errors,
  );
  const arrayMin = integer(
    "--generator-array-min",
    args["generator-array-min"],
    { min: 0 },
    errors,
  );
  const arrayMax = integer(
    "--generator-array-max",
    args["generator-array-max"],
    { min: 0 },
    errors,
  );
  if (
    arrayMin !== undefined && arrayMax !== undefined && arrayMin > arrayMax
  ) {
    errors.push(
      `--generator-array-min (${arrayMin}) is greater than --generator-array-max (${arrayMax})`,
    );
  }
  const seed = integer(
    "--generator-seed",
    args["generator-seed"],
    {},
    errors,
  );
  const streamCount = integer(
    "--stream-count",
    args["stream-count"],
    { min: 1, max: 1000 },
    errors,
  );
  const streamInterval = integer(
    "--stream-interval",
    args["stream-interval"],
    { min: 0, max: 10000 },
    errors,
  );

  if (errors.length > 0) return fail();
  return done({
    kind: "serve",
    specPath: first,
    autoReload: args["auto-reload"],
    options: {
      logLevel,
      logFormat,
      logBodies: args["log-bodies"],
      quiet: args.quiet,
      rejectOnSdkError: args["reject-on-sdk-error"],
      portOverride: port,
      host,
      failOnAmbiguous: args["fail-on-ambiguous"],
      failOnWarnings: args["fail-on-warnings"],
      validator: {
        queryArrayFormat,
        queryObjectFormat,
        formArrayFormat,
        formObjectFormat,
      },
      // --generator-array-size sets both.
      generator: {
        arrayMin: arraySize ?? arrayMin,
        arrayMax: arraySize ?? arrayMax,
        seed,
      },
      streaming: { count: streamCount, interval: streamInterval },
    },
  });

  function done(command: Command): CommandLine {
    return errors.length > 0 ? fail() : { ok: true, command, noColor };
  }
}

/**
 * "Unknown option --x", with the known long option nearest to it when it
 * is one. A one-letter option is not guessed at: every other letter is
 * one edit away.
 */
function unknownFlag(arg: string): string {
  const written = arg.split("=")[0] ?? arg;
  if (written.startsWith("--")) {
    const nearest = closestString(written, LONG_FLAGS);
    const close = levenshteinDistance(written, nearest) <=
      Math.max(2, Math.floor(written.length / 4));
    if (close) return `Unknown option ${written}. Did you mean ${nearest}?`;
  }
  return `Unknown option ${written}. See steady --help`;
}

function oneOf<T extends string>(
  flag: string,
  value: string | undefined,
  allowed: readonly T[],
  errors: string[],
): T | undefined {
  if (value === undefined) return undefined;
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) {
    errors.push(
      `Invalid ${flag}: ${JSON.stringify(value)}. Valid values: ${
        allowed.join(", ")
      }`,
    );
  }
  return found;
}

function format<T extends string>(
  flag: string,
  value: string | undefined,
  isValid: (value: string) => value is T,
  allowed: readonly string[],
  errors: string[],
): T | undefined {
  if (value === undefined) return undefined;
  if (isValid(value)) return value;
  errors.push(
    `Invalid ${flag}: ${JSON.stringify(value)}. Valid values: ${
      allowed.join(", ")
    }`,
  );
  return undefined;
}

/** Bounds of an integer flag; absent means unbounded on that side. */
interface Bounds {
  min?: number;
  max?: number;
}

function describeBounds({ min, max }: Bounds): string {
  if (min !== undefined && max !== undefined) {
    return `an integer from ${min} to ${max}`;
  }
  if (min === 0) return "a non-negative integer";
  if (min !== undefined) return `an integer of at least ${min}`;
  return "an integer";
}

/** An integer within `bounds`, written in decimal and nothing else. */
function integer(
  flag: string,
  value: string | undefined,
  bounds: Bounds,
  errors: string[],
): number | undefined {
  if (value === undefined) return undefined;
  const n = /^-?\d+$/.test(value) ? Number(value) : NaN;
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } =
    bounds;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    errors.push(
      value === ""
        ? `${flag} needs a value: ${describeBounds(bounds)}`
        : `Invalid ${flag}: ${JSON.stringify(value)}. Expected ${
          describeBounds(bounds)
        }`,
    );
    return undefined;
  }
  return n;
}
