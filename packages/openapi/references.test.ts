import { assertEquals } from "@std/assert";
import { DOCUMENT_BASE } from "@steady/json-schema";
import { resolveReference } from "./references.ts";

const document = {
  components: {
    schemas: { User: { type: "object" }, "a/b": { type: "string" } },
  },
  list: [1, 2],
};

Deno.test("resolveReference: a JSON Pointer fragment into the document", () => {
  assertEquals(resolveReference(document, "#/components/schemas/User"), {
    found: true,
    path: ["components", "schemas", "User"],
    value: { type: "object" },
    base: DOCUMENT_BASE,
  });
  assertEquals(resolveReference(document, "#/components/schemas/a~1b"), {
    found: true,
    path: ["components", "schemas", "a/b"],
    value: { type: "string" },
    base: DOCUMENT_BASE,
  });
  assertEquals(resolveReference(document, "#").found, true);
});

Deno.test("resolveReference: a pointer that names nothing", () => {
  const result = resolveReference(document, "#/components/schemas/Nope");
  assertEquals(result.found, false);
  if (!result.found) assertEquals(result.reason, "not-found");
  const index = resolveReference(document, "#/list/5");
  assertEquals(index.found ? "found" : index.reason, "not-found");
});

Deno.test("resolveReference: a reference to another document is not followed", () => {
  for (
    const ref of [
      "other.yaml#/components/schemas/X",
      "./schemas/user.json",
      "../policies.yaml",
      "/abs/path.yaml#/X",
      "https://example.com/spec.yaml#/X",
      "User",
    ]
  ) {
    const result = resolveReference(document, ref);
    assertEquals(result.found ? "found" : result.reason, "other-document", ref);
  }
});

Deno.test("resolveReference: a malformed pointer fragment is invalid, with a reason", () => {
  for (const ref of ["##/components", "#/a%zz", "#/a~2b"]) {
    const result = resolveReference(document, ref);
    assertEquals(result.found ? "found" : result.reason, "invalid", ref);
    if (!result.found) assertEquals(result.detail.length > 0, true, ref);
  }
});

Deno.test("resolveReference: a plain-name fragment names an anchor", () => {
  const result = resolveReference(document, "#Named");
  assertEquals(result.found ? "found" : result.reason, "anchor");
});
