/**
 * Header declarations OpenAPI says SHALL be ignored. The same three rules,
 * word for word, in 3.0.3 and 3.1.0:
 *
 * - Parameter Object, `name`: "If `in` is `"header"` and the `name` field
 *   is `"Accept"`, `"Content-Type"` or `"Authorization"`, the parameter
 *   definition SHALL be ignored." Content negotiation, the request body
 *   and security schemes describe those headers.
 * - Response Object, `headers`: "If a response header is defined with the
 *   name `"Content-Type"`, it SHALL be ignored." The response's content
 *   describes it.
 * - Encoding Object, `headers`: "`Content-Type` is described separately
 *   and SHALL be ignored in this section." The encoding's `contentType`
 *   describes it.
 *
 * HTTP field names are case-insensitive (RFC 9110, section 5.1; the
 * Response Object says so too), so the names are compared without case.
 */

/** Where a header is declared. */
export type HeaderDeclaration = "parameter" | "response" | "encoding";

const IGNORED: Readonly<Record<HeaderDeclaration, ReadonlySet<string>>> = {
  parameter: new Set(["accept", "content-type", "authorization"]),
  response: new Set(["content-type"]),
  encoding: new Set(["content-type"]),
};

/** Whether OpenAPI says a header declared there under this name is ignored. */
export function isIgnoredHeader(
  declaration: HeaderDeclaration,
  name: string,
): boolean {
  return IGNORED[declaration].has(name.toLowerCase());
}
