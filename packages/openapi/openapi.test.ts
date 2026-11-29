import { assertEquals } from "@std/assert";
import { HTTP_METHODS, isHttpMethod } from "./openapi.ts";

Deno.test("isHttpMethod: the operation fields of a Path Item", () => {
  assertEquals(HTTP_METHODS.filter(isHttpMethod), [...HTTP_METHODS]);
  assertEquals([...HTTP_METHODS].sort(), [
    "delete",
    "get",
    "head",
    "options",
    "patch",
    "post",
    "put",
    "query",
    "trace",
  ]);
});

Deno.test("isHttpMethod: other Path Item fields and names are not operations", () => {
  // The other fixed fields of a Path Item, an extension, field names in
  // another case (fields are case-sensitive), and names every object
  // inherits.
  for (
    const name of [
      "$ref",
      "summary",
      "description",
      "servers",
      "parameters",
      "x-get",
      "GET",
      "Get",
      "",
      "constructor",
      "toString",
      "__proto__",
    ]
  ) {
    assertEquals(isHttpMethod(name), false, name);
  }
});
