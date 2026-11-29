import { assertEquals } from "@std/assert";
import {
  parseUriReference,
  removeDotSegments,
  resolveUriReference,
  splitFragment,
} from "./uri.ts";

/** RFC 3986, section 5.4: "the following examples ... base URI of". */
const BASE = "http://a/b/c/d;p?q";

const NORMAL: [string, string][] = [
  ["g:h", "g:h"],
  ["g", "http://a/b/c/g"],
  ["./g", "http://a/b/c/g"],
  ["g/", "http://a/b/c/g/"],
  ["/g", "http://a/g"],
  ["//g", "http://g"],
  ["?y", "http://a/b/c/d;p?y"],
  ["g?y", "http://a/b/c/g?y"],
  ["#s", "http://a/b/c/d;p?q#s"],
  ["g#s", "http://a/b/c/g#s"],
  ["g?y#s", "http://a/b/c/g?y#s"],
  [";x", "http://a/b/c/;x"],
  ["g;x", "http://a/b/c/g;x"],
  ["g;x?y#s", "http://a/b/c/g;x?y#s"],
  ["", "http://a/b/c/d;p?q"],
  [".", "http://a/b/c/"],
  ["./", "http://a/b/c/"],
  ["..", "http://a/b/"],
  ["../", "http://a/b/"],
  ["../g", "http://a/b/g"],
  ["../..", "http://a/"],
  ["../../", "http://a/"],
  ["../../g", "http://a/g"],
];

const ABNORMAL: [string, string][] = [
  ["../../../g", "http://a/g"],
  ["../../../../g", "http://a/g"],
  ["/./g", "http://a/g"],
  ["/../g", "http://a/g"],
  ["g.", "http://a/b/c/g."],
  [".g", "http://a/b/c/.g"],
  ["g..", "http://a/b/c/g.."],
  ["..g", "http://a/b/c/..g"],
  ["./../g", "http://a/b/g"],
  ["./g/.", "http://a/b/c/g/"],
  ["g/./h", "http://a/b/c/g/h"],
  ["g/../h", "http://a/b/c/h"],
  ["g;x=1/./y", "http://a/b/c/g;x=1/y"],
  ["g;x=1/../y", "http://a/b/c/y"],
  ["g?y/./x", "http://a/b/c/g?y/./x"],
  ["g?y/../x", "http://a/b/c/g?y/../x"],
  ["g#s/./x", "http://a/b/c/g#s/./x"],
  ["g#s/../x", "http://a/b/c/g#s/../x"],
  // "for strict parsers"
  ["http:g", "http:g"],
];

Deno.test("resolveUriReference: RFC 3986 section 5.4.1, normal examples", () => {
  for (const [reference, target] of NORMAL) {
    assertEquals(resolveUriReference(reference, BASE), target, reference);
  }
});

Deno.test("resolveUriReference: RFC 3986 section 5.4.2, abnormal examples", () => {
  for (const [reference, target] of ABNORMAL) {
    assertEquals(resolveUriReference(reference, BASE), target, reference);
  }
});

Deno.test("resolveUriReference: URN bases, as JSON Schema documents use them", () => {
  const urn = "urn:uuid:deadbeef-1234-ffff-ffff-4321feebdaed";
  assertEquals(resolveUriReference("#/$defs/bar", urn), `${urn}#/$defs/bar`);
  assertEquals(resolveUriReference("#something", urn), `${urn}#something`);
  assertEquals(
    resolveUriReference("urn:uuid:other#x", urn),
    "urn:uuid:other#x",
  );
});

Deno.test("removeDotSegments: RFC 3986 section 5.2.4, the two traces", () => {
  assertEquals(removeDotSegments("/a/b/c/./../../g"), "/a/g");
  assertEquals(removeDotSegments("mid/content=5/../6"), "mid/6");
});

Deno.test("parseUriReference: RFC 3986 Appendix B, the example", () => {
  assertEquals(
    parseUriReference("http://www.ics.uci.edu/pub/ietf/uri/#Related"),
    {
      scheme: "http",
      authority: "www.ics.uci.edu",
      path: "/pub/ietf/uri/",
      fragment: "Related",
    },
  );
});

Deno.test("splitFragment: no fragment, an empty one, a name, a pointer", () => {
  assertEquals(splitFragment("http://x/y"), {
    absolute: "http://x/y",
    fragment: undefined,
  });
  assertEquals(splitFragment("http://x/y#"), {
    absolute: "http://x/y",
    fragment: "",
  });
  assertEquals(splitFragment("urn:a#foo").fragment, "foo");
  assertEquals(splitFragment("urn:a#/$defs/x").fragment, "/$defs/x");
});
