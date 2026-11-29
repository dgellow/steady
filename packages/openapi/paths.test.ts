import { assertEquals } from "@std/assert";
import { readPaths } from "./paths.ts";

const op = (description: string) => ({
  responses: { "200": { description } },
});

Deno.test("readPaths: templates in document order; extensions are not templates", () => {
  const reading = readPaths({
    paths: {
      "/b": { get: op("b") },
      "x-meta": { owner: "team" },
      "/a": { post: op("a") },
      "users": { get: op("u") },
    },
  });
  assertEquals(reading.entries.map((e) => e.template), ["/b", "/a"]);
  assertEquals(reading.invalidKeys, ["users"]);
  assertEquals(reading.byTemplate.get("/a")?.item, { post: op("a") });
});

Deno.test("readPaths: a $ref is followed, and fields are located where they are", () => {
  const document = {
    paths: {
      "/a": { get: op("a") },
      "/b": { $ref: "#/paths/~1a" },
      "/c": { $ref: "#/components/pathItems/C" },
    },
    components: { pathItems: { C: { $ref: "#/paths/~1a" } } },
  };
  const reading = readPaths(document);
  for (const template of ["/b", "/c"]) {
    const entry = reading.byTemplate.get(template);
    assertEquals(entry?.item, { get: op("a") }, template);
    assertEquals(entry?.fieldPath("get"), ["paths", "/a", "get"], template);
    assertEquals(
      entry?.fieldPath("put"),
      ["paths", template, "put"],
      template,
    );
  }
  assertEquals(reading.shadowed, []);
});

Deno.test("readPaths: fields beside a $ref are kept, and the referenced Path Item wins a conflict", () => {
  const document = {
    paths: {
      "/a": { get: op("referenced"), summary: "A" },
      "/b": { $ref: "#/paths/~1a", get: op("beside"), post: op("only here") },
    },
  };
  const entry = readPaths(document).byTemplate.get("/b");
  assertEquals(entry?.item, {
    get: op("referenced"),
    summary: "A",
    post: op("only here"),
  });
  assertEquals(entry?.fieldPath("post"), ["paths", "/b", "post"]);
  assertEquals(entry?.fieldPath("get"), ["paths", "/a", "get"]);
  assertEquals(readPaths(document).shadowed, [{
    template: "/b",
    field: "get",
    path: ["paths", "/b", "get"],
    usedPath: ["paths", "/a", "get"],
  }]);
});

Deno.test("readPaths: a reference that does not resolve, or that cycles, stops there", () => {
  const document = {
    paths: {
      "/missing": { $ref: "#/components/pathItems/Missing", get: op("m") },
      "/loop": { $ref: "#/paths/~1loop" },
      "/x": { $ref: "#/paths/~1y" },
      "/y": { $ref: "#/paths/~1x", put: op("y") },
    },
  };
  const reading = readPaths(document);
  assertEquals(reading.byTemplate.get("/missing")?.item, { get: op("m") });
  assertEquals(reading.byTemplate.get("/loop")?.item, {});
  assertEquals(reading.byTemplate.get("/x")?.item, { put: op("y") });
  assertEquals(reading.byTemplate.get("/x")?.fieldPath("put"), [
    "paths",
    "/y",
    "put",
  ]);
});

Deno.test("readPaths: one reading per Paths Object", () => {
  const document = { paths: { "/a": { get: op("a") } } };
  assertEquals(readPaths(document) === readPaths(document), true);
});
