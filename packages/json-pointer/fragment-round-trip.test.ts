/**
 * A fragment pointer is the URI form of a JSON Pointer (RFC 6901, section
 * 6): "percent-encoding those characters not allowed by the fragment
 * rule", e.g. `#/c%25d` for the member "c%d". Parsing percent-decodes, so
 * formatting has to encode at least "%", or the two are not inverses.
 * Steady encodes only "%": every other character decodes to itself, and
 * the pointer a person reads in a diagnostic stays as written.
 */

import { assertEquals } from "@std/assert";
import fc from "fast-check";
import {
  formatFragmentPointer,
  parseFragmentPointer,
  resolve,
} from "./json-pointer.ts";
import { formatLink, linkPath } from "./path-link.ts";

/**
 * Segments made mostly of the characters that matter here: "%" and hex
 * digits (percent-escapes), "~" and "/" (RFC 6901 escapes), and others.
 */
const segment = fc.string({
  unit: fc.oneof(
    fc.constantFrom("%", "~", "/", "0", "1", "2", "5", "a", "F", " ", "\u00e9"),
    fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
  ),
});

Deno.test("parseFragmentPointer(formatFragmentPointer(p)) is p, for any p", () => {
  fc.assert(
    fc.property(fc.array(segment), (path) => {
      assertEquals(parseFragmentPointer(formatFragmentPointer(path)), path);
    }),
    { seed: 20261129, numRuns: 2000 },
  );
});

Deno.test("formatLink formats as formatFragmentPointer does", () => {
  fc.assert(
    fc.property(fc.array(segment), (path) => {
      assertEquals(formatLink(linkPath(path)), formatFragmentPointer(path));
    }),
    { seed: 20261129, numRuns: 2000 },
  );
});

Deno.test("a member with % is found again through its pointer", () => {
  const document = { schemas: { "100%": { type: "integer" }, "a%20b": 1 } };
  assertEquals(formatFragmentPointer(["schemas", "100%"]), "#/schemas/100%25");
  assertEquals(
    resolve(document, formatFragmentPointer(["schemas", "100%"])),
    { type: "integer" },
  );
  assertEquals(
    resolve(document, formatFragmentPointer(["schemas", "a%20b"])),
    1,
  );
});

Deno.test("only % is encoded: a pointer stays readable", () => {
  assertEquals(
    formatFragmentPointer(["paths", "/users/{id}", "get", "café au lait"]),
    "#/paths/~1users~1{id}/get/café au lait",
  );
});
