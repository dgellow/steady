import { assertEquals } from "@std/assert";
import { type HeaderDeclaration, isIgnoredHeader } from "./ignored-headers.ts";

Deno.test("isIgnoredHeader: Accept, Content-Type and Authorization parameters, any case", () => {
  for (
    const name of [
      "Accept",
      "accept",
      "Content-Type",
      "content-TYPE",
      "Authorization",
      "AUTHORIZATION",
    ]
  ) {
    assertEquals(isIgnoredHeader("parameter", name), true, name);
  }
  for (const name of ["X-Accept", "Accept-Language", "Content-Length", ""]) {
    assertEquals(isIgnoredHeader("parameter", name), false, name);
  }
});

Deno.test("isIgnoredHeader: only Content-Type among response and encoding headers", () => {
  const declarations: HeaderDeclaration[] = ["response", "encoding"];
  for (const declaration of declarations) {
    assertEquals(isIgnoredHeader(declaration, "Content-Type"), true);
    assertEquals(isIgnoredHeader(declaration, "content-type"), true);
    assertEquals(isIgnoredHeader(declaration, "Accept"), false);
    assertEquals(isIgnoredHeader(declaration, "Authorization"), false);
  }
});
