/**
 * The `X-Steady-*` request headers that change how one request is handled,
 * read once per request into `RequestOverrides`.
 *
 * A header whose value Steady cannot use is a problem: the request is
 * handled with the server's own setting for it, and the problem is named on
 * the response (`X-Steady-Override-Error`) and in the log. A test harness
 * that mistypes a value learns it from the response it gets.
 */

import {
  HEADERS,
  isValidArrayFormat,
  isValidObjectFormat,
  type QueryArrayFormat,
  type QueryObjectFormat,
  VALID_ARRAY_FORMATS,
  VALID_OBJECT_FORMATS,
} from "../types.ts";
import {
  readBoolean,
  type Reading,
  readInteger,
  SETTING_BOUNDS,
} from "../settings.ts";

export interface RequestOverrides {
  rejectOnSdkError?: boolean;
  queryArrayFormat?: QueryArrayFormat;
  queryObjectFormat?: QueryObjectFormat;
  formArrayFormat?: QueryArrayFormat;
  formObjectFormat?: QueryObjectFormat;
  /** Minimum size of a generated array. */
  arrayMin?: number;
  /** Maximum size of a generated array. */
  arrayMax?: number;
  /** -1 asks for a random seed. */
  seed?: number;
  streamCount?: number;
  streamInterval?: number;
}

/** A header Steady could not use, and why. */
export interface OverrideProblem {
  header: string;
  value: string;
  expected: string;
}

export interface OverrideReading {
  overrides: RequestOverrides;
  problems: OverrideProblem[];
}

function choice<T extends string>(
  isValid: (value: string) => value is T,
  allowed: readonly string[],
): (text: string) => Reading<T> {
  return (text) =>
    isValid(text)
      ? { ok: true, value: text }
      : { ok: false, expected: `one of ${allowed.join(", ")}` };
}

const arrayFormat = choice(isValidArrayFormat, VALID_ARRAY_FORMATS);
const objectFormat = choice(isValidObjectFormat, VALID_OBJECT_FORMATS);

/** Read the override headers of a request. */
export function readOverrides(headers: Headers): OverrideReading {
  const problems: OverrideProblem[] = [];
  function read<T>(
    header: string,
    reader: (text: string) => Reading<T>,
  ): T | undefined {
    const value = headers.get(header);
    if (value === null) return undefined;
    const reading = reader(value);
    if (reading.ok) return reading.value;
    problems.push({ header, value, expected: reading.expected });
    return undefined;
  }
  const size = (text: string) => readInteger(text, SETTING_BOUNDS.arraySize);

  const arraySize = read(HEADERS.ARRAY_SIZE, size);
  let arrayMin = arraySize ?? read(HEADERS.ARRAY_MIN, size);
  let arrayMax = arraySize ?? read(HEADERS.ARRAY_MAX, size);
  if (
    arraySize === undefined && arrayMin !== undefined &&
    arrayMax !== undefined && arrayMin > arrayMax
  ) {
    problems.push({
      header: HEADERS.ARRAY_MIN,
      value: String(arrayMin),
      expected: `at most ${HEADERS.ARRAY_MAX} (${arrayMax})`,
    });
    arrayMin = undefined;
    arrayMax = undefined;
  }

  const overrides: RequestOverrides = {
    rejectOnSdkError: read(HEADERS.REJECT_ON_ERROR, readBoolean),
    queryArrayFormat: read(HEADERS.QUERY_ARRAY_FORMAT, arrayFormat),
    queryObjectFormat: read(HEADERS.QUERY_OBJECT_FORMAT, objectFormat),
    formArrayFormat: read(HEADERS.FORM_ARRAY_FORMAT, arrayFormat),
    formObjectFormat: read(HEADERS.FORM_OBJECT_FORMAT, objectFormat),
    arrayMin,
    arrayMax,
    seed: read(HEADERS.SEED, (text) => readInteger(text, SETTING_BOUNDS.seed)),
    streamCount: read(
      HEADERS.STREAM_COUNT,
      (text) => readInteger(text, SETTING_BOUNDS.streamCount),
    ),
    streamInterval: read(
      HEADERS.STREAM_INTERVAL_MS,
      (text) => readInteger(text, SETTING_BOUNDS.streamInterval),
    ),
  };
  return { overrides, problems };
}

/** One problem as a sentence, for the response header and the log. */
export function describeProblem(problem: OverrideProblem): string {
  return `${problem.header}: ${
    JSON.stringify(problem.value)
  } is not ${problem.expected}; the server's setting is used`;
}
