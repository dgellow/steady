/**
 * URI references, resolved as RFC 3986 section 5 defines it.
 *
 * JSON Schema identifies schemas by URI: `$id` sets the base URI of a
 * schema resource and `$ref` is a URI reference resolved against it
 * (2020-12 Core, section 8.2). WHATWG's `URL` is not RFC 3986: it cannot
 * resolve a relative reference against a `urn:` base, which JSON Schema
 * documents use. This module follows the RFC's own algorithm.
 */

/** The five components of a URI reference; undefined is not empty. */
export interface UriParts {
  scheme?: string;
  authority?: string;
  path: string;
  query?: string;
  fragment?: string;
}

/**
 * RFC 3986, Appendix B: "the regular expression for breaking-down a
 * well-formed URI reference into its components". A fixed expression of
 * this module, never one from a spec.
 */
const URI_REFERENCE =
  /^(([^:/?#]+):)?(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?$/s;

/** Split a URI reference into its components (RFC 3986, Appendix B). */
export function parseUriReference(reference: string): UriParts {
  const match = URI_REFERENCE.exec(reference);
  // The expression matches every string.
  if (!match) return { path: reference };
  const parts: UriParts = { path: match[5] ?? "" };
  if (match[1] !== undefined) parts.scheme = match[2];
  if (match[3] !== undefined) parts.authority = match[4];
  if (match[6] !== undefined) parts.query = match[7];
  if (match[8] !== undefined) parts.fragment = match[9];
  return parts;
}

/** Join components into a URI reference (RFC 3986, section 5.3). */
export function formatUri(parts: UriParts): string {
  let result = "";
  if (parts.scheme !== undefined) result += `${parts.scheme}:`;
  if (parts.authority !== undefined) result += `//${parts.authority}`;
  result += parts.path;
  if (parts.query !== undefined) result += `?${parts.query}`;
  if (parts.fragment !== undefined) result += `#${parts.fragment}`;
  return result;
}

/** RFC 3986, section 5.2.4. */
export function removeDotSegments(path: string): string {
  let input = path;
  let output = "";
  while (input.length > 0) {
    if (input.startsWith("../")) input = input.slice(3);
    else if (input.startsWith("./")) input = input.slice(2);
    else if (input.startsWith("/./")) input = input.slice(2);
    else if (input === "/.") input = "/";
    else if (input.startsWith("/../") || input === "/..") {
      input = "/" + input.slice(input === "/.." ? 3 : 4);
      const last = output.lastIndexOf("/");
      output = last === -1 ? "" : output.slice(0, last);
    } else if (input === "." || input === "..") input = "";
    else {
      const next = input.indexOf("/", input.startsWith("/") ? 1 : 0);
      const end = next === -1 ? input.length : next;
      output += input.slice(0, end);
      input = input.slice(end);
    }
  }
  return output;
}

/** RFC 3986, section 5.2.3. */
function mergePaths(base: UriParts, referencePath: string): string {
  if (base.authority !== undefined && base.path === "") {
    return `/${referencePath}`;
  }
  const last = base.path.lastIndexOf("/");
  return last === -1
    ? referencePath
    : base.path.slice(0, last + 1) + referencePath;
}

/**
 * The target URI of `reference` against `base` (RFC 3986, section 5.2.2,
 * strict: a scheme in the reference is never ignored).
 */
export function resolveUriReference(reference: string, base: string): string {
  const r = parseUriReference(reference);
  const b = parseUriReference(base);
  const t: UriParts = { path: "" };
  if (r.scheme !== undefined) {
    t.scheme = r.scheme;
    t.authority = r.authority;
    t.path = removeDotSegments(r.path);
    t.query = r.query;
  } else {
    if (r.authority !== undefined) {
      t.authority = r.authority;
      t.path = removeDotSegments(r.path);
      t.query = r.query;
    } else {
      if (r.path === "") {
        t.path = b.path;
        t.query = r.query !== undefined ? r.query : b.query;
      } else {
        t.path = r.path.startsWith("/")
          ? removeDotSegments(r.path)
          : removeDotSegments(mergePaths(b, r.path));
        t.query = r.query;
      }
      t.authority = b.authority;
    }
    t.scheme = b.scheme;
  }
  t.fragment = r.fragment;
  // Undefined components stay undefined; drop the keys so formatting reads
  // them as absent.
  return formatUri(definedOnly(t));
}

function definedOnly(parts: UriParts): UriParts {
  const result: UriParts = { path: parts.path };
  if (parts.scheme !== undefined) result.scheme = parts.scheme;
  if (parts.authority !== undefined) result.authority = parts.authority;
  if (parts.query !== undefined) result.query = parts.query;
  if (parts.fragment !== undefined) result.fragment = parts.fragment;
  return result;
}

/**
 * A URI without its fragment, and the fragment (undefined when there is
 * none, "" when it is empty, as in "#").
 */
export function splitFragment(
  uri: string,
): { absolute: string; fragment: string | undefined } {
  const hash = uri.indexOf("#");
  return hash === -1
    ? { absolute: uri, fragment: undefined }
    : { absolute: uri.slice(0, hash), fragment: uri.slice(hash + 1) };
}
