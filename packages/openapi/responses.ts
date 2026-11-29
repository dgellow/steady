/**
 * The members of a Responses Object, and the response a mock answers with.
 *
 * OpenAPI 3.0.3 and 3.1.0, Responses Object: a member is named by an HTTP
 * status code ("200"), a range of status codes ("2XX"; "Only the following
 * range definitions are allowed: 1XX, 2XX, 3XX, 4XX, and 5XX"), "default"
 * ("responses other than the ones declared for specific HTTP response
 * codes"), or is a specification extension ("x-").
 *
 * The specification spells ranges with an uppercase X. A lowercase "2xx"
 * can only mean the same range, so it is read as the range and the startup
 * analysis notes it.
 *
 * Every consumer of a response key reads it through `parseResponseKey`:
 * the router, the startup analysis and the response generator agree on
 * what a key means because none of them reads the string itself.
 */

/** First digit of a status code (RFC 9110, section 15). */
export type StatusClass = 1 | 2 | 3 | 4 | 5;

/** What the name of a member of a Responses Object denotes. */
export type ResponseKey =
  | { kind: "status"; status: number }
  | { kind: "range"; range: StatusClass; lowercase: boolean }
  | { kind: "default" }
  | { kind: "extension" }
  | { kind: "invalid" };

const DIGIT_0 = 48;
const DIGIT_9 = 57;

function statusClass(code: number): StatusClass | null {
  switch (code) {
    case DIGIT_0 + 1:
      return 1;
    case DIGIT_0 + 2:
      return 2;
    case DIGIT_0 + 3:
      return 3;
    case DIGIT_0 + 4:
      return 4;
    case DIGIT_0 + 5:
      return 5;
    default:
      return null;
  }
}

function isDigit(code: number): boolean {
  return code >= DIGIT_0 && code <= DIGIT_9;
}

/** Read the name of a member of a Responses Object. */
export function parseResponseKey(key: string): ResponseKey {
  if (key === "default") return { kind: "default" };
  if (key.startsWith("x-")) return { kind: "extension" };
  if (key.length !== 3) return { kind: "invalid" };

  const range = statusClass(key.charCodeAt(0));
  if (range === null) return { kind: "invalid" };

  const second = key.charCodeAt(1);
  const third = key.charCodeAt(2);
  if (isDigit(second) && isDigit(third)) {
    return {
      kind: "status",
      status: range * 100 + (second - DIGIT_0) * 10 + (third - DIGIT_0),
    };
  }
  if (key[1] === "X" && key[2] === "X") {
    return { kind: "range", range, lowercase: false };
  }
  if (key[1] === "x" && key[2] === "x") {
    return { kind: "range", range, lowercase: true };
  }
  return { kind: "invalid" };
}

/** The response a request gets when nothing else decides it. */
export interface SelectedResponse {
  /** The status the mock answers with. */
  readonly status: number;
  /**
   * The member of the Responses Object that describes that status, or null
   * when the operation has none.
   */
  readonly key: string | null;
}

/**
 * Status classes in the order the mock prefers them: a success, then a
 * redirect (an operation that declares only a redirect documents it as its
 * outcome), then 101 Switching Protocols. Errors come after `default`.
 *
 * The other informational statuses (100, 102, 103, and the range 1XX) are
 * interim responses that precede the final one (RFC 9110, section 15.2),
 * so they are never the answer. Fetch's Response constructor refuses
 * them too.
 */
const CLASS_ORDER: readonly StatusClass[] = [2, 3, 1];
const ERROR_ORDER: readonly StatusClass[] = [4, 5];

/** Among explicit successes, these come first, in this order. */
const PREFERRED_SUCCESS: readonly number[] = [200, 201, 204];

/**
 * How much the mock prefers a key; lower is preferred. Within a class an
 * explicit status comes before the range, and a lower status before a
 * higher one.
 */
function preference(key: ResponseKey): number | null {
  // Each tier spans 10000: enough for "100 + status" and for a range's
  // case. Tiers: explicit class, then range, for each class in
  // CLASS_ORDER; then default; then explicit and range for each error
  // class.
  const TIER = 10000;
  switch (key.kind) {
    case "status": {
      if (isInterimStatus(key.status)) return null;
      const cls = Math.floor(key.status / 100);
      const index = CLASS_ORDER.findIndex((c) => c === cls);
      if (index >= 0) {
        const preferred = PREFERRED_SUCCESS.indexOf(key.status);
        const within = preferred >= 0 ? preferred : 100 + key.status;
        return 2 * index * TIER + within;
      }
      const error = ERROR_ORDER.findIndex((c) => c === cls);
      return (2 * CLASS_ORDER.length + 1 + 2 * error) * TIER + key.status;
    }
    case "range": {
      if (key.range === 1) return null;
      const within = key.lowercase ? 1 : 0;
      const index = CLASS_ORDER.indexOf(key.range);
      if (index >= 0) return (2 * index + 1) * TIER + within;
      const error = ERROR_ORDER.indexOf(key.range);
      return (2 * CLASS_ORDER.length + 2 + 2 * error) * TIER + within;
    }
    case "default":
      return 2 * CLASS_ORDER.length * TIER;
    case "extension":
    case "invalid":
      return null;
  }
}

/** The status a key answers with once it is selected. */
function statusOf(key: ResponseKey): number {
  switch (key.kind) {
    case "status":
      return key.status;
    case "range":
      // RFC 9110, section 15: the x00 code is the one that stands for its
      // class ("treat an unrecognized status code as being equivalent to
      // the x00 status code of that class").
      return key.range * 100;
    default:
      // `default` describes any status not declared, including 200.
      return 200;
  }
}

/**
 * The response the mock answers a valid request with.
 *
 * A declared success first (200, 201, 204, then the lowest other 2xx, then
 * 2XX), then a redirect, then 101, then `default` as 200, and only then an
 * error. An operation without a member the mock can answer with is
 * answered 200 with no response object; the startup analysis reports it
 * (E1010, E1019, E1025).
 */
export function selectResponse(
  responses: Readonly<Record<string, unknown>> | undefined,
): SelectedResponse {
  let best: { key: string; parsed: ResponseKey; rank: number } | null = null;
  for (const key of Object.keys(responses ?? {})) {
    const parsed = parseResponseKey(key);
    const rank = preference(parsed);
    if (rank === null) continue;
    if (best === null || rank < best.rank) best = { key, parsed, rank };
  }
  if (best === null) return { status: 200, key: null };
  return { status: statusOf(best.parsed), key: best.key };
}

/**
 * Statuses whose responses have no content (Fetch Standard, "null body
 * status": 101, 103, 204, 205, 304; RFC 9110, sections 15.2, 15.3.5,
 * 15.3.6 and 15.4.5). Fetch's Response constructor refuses a body for
 * them.
 */
export function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 103 || status === 204 ||
    status === 205 || status === 304;
}

/**
 * Informational statuses other than 101 Switching Protocols: interim
 * responses that precede the final one (RFC 9110, section 15.2). A mock
 * never answers with one.
 */
export function isInterimStatus(status: number): boolean {
  return status >= 100 && status < 200 && status !== 101;
}

/**
 * Statuses a client follows to the URI in Location (Fetch Standard,
 * "redirect status": 301, 302, 303, 307, 308). 300 and 304 are 3xx but
 * not redirects to a Location.
 */
export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 ||
    status === 307 || status === 308;
}
