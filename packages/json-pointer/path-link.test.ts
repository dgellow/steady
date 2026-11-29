import { assertEquals, assertStrictEquals } from "@std/assert";
import { formatFragmentPointer } from "./json-pointer.ts";
import {
  extendPath,
  formatLink,
  linkPath,
  type PathLink,
  pathOf,
  ROOT,
} from "./path-link.ts";

Deno.test("PathLink - the root is the empty path", () => {
  assertEquals(pathOf(ROOT), []);
});

Deno.test("PathLink - extending appends one segment", () => {
  const at = extendPath(extendPath(ROOT, "components"), "schemas");
  assertEquals(pathOf(at), ["components", "schemas"]);
});

Deno.test("PathLink - a link shares its parent, it does not copy it", () => {
  const parent = linkPath(["paths", "/users"]);
  const a = extendPath(parent, "get");
  const b = extendPath(parent, "post");
  assertStrictEquals(a.parent, parent);
  assertStrictEquals(b.parent, parent);
  assertEquals(pathOf(a), ["paths", "/users", "get"]);
  assertEquals(pathOf(b), ["paths", "/users", "post"]);
});

Deno.test("PathLink - linkPath and pathOf are inverses", () => {
  for (
    const path of [
      [],
      [""],
      ["a"],
      ["a/b", "~", "", "0"],
      ["paths", "/users/{id}", "get", "responses", "200"],
    ]
  ) {
    assertEquals(pathOf(linkPath(path)), path);
  }
});

Deno.test("PathLink - linkPath continues from a given link", () => {
  const base = linkPath(["components"]);
  assertEquals(pathOf(linkPath(["schemas", "User"], base)), [
    "components",
    "schemas",
    "User",
  ]);
});

Deno.test("PathLink - depth does not use the call stack", () => {
  let at = ROOT;
  for (let i = 0; i < 200_000; i++) at = extendPath(at, "x");
  assertEquals(pathOf(at).length, 200_000);
});

Deno.test("formatLink - equals formatFragmentPointer(pathOf(link)) for every link", () => {
  const segments = ["a", "~", "/", "~1", "a/b~c", "", "0", "ünï", "%20"];
  const links: (PathLink | null)[] = [ROOT];
  // Every path of up to three segments from the list, sharing parents.
  for (let depth = 0; depth < 3; depth++) {
    for (const parent of [...links]) {
      for (const segment of segments) links.push(extendPath(parent, segment));
    }
  }
  for (const link of links) {
    assertEquals(formatLink(link), formatFragmentPointer(pathOf(link)));
  }
  // A second time, from the cache.
  for (const link of links) {
    assertEquals(formatLink(link), formatFragmentPointer(pathOf(link)));
  }
});

Deno.test("formatLink - deep chains do not use the call stack", () => {
  let at: PathLink | null = ROOT;
  for (let i = 0; i < 100_000; i++) at = extendPath(at, "x");
  assertEquals(formatLink(at).length, 1 + 100_000 * 2);
});
