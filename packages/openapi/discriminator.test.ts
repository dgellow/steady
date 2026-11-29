import { assertEquals } from "@std/assert";
import { SchemaRegistry } from "@steady/json-schema";
import { discriminatedVariant, discriminatingValues } from "./discriminator.ts";

const document = {
  components: {
    schemas: {
      Cat: { type: "object" },
      Dog: { type: "object" },
      Lizard: { type: "object" },
    },
  },
};
const registry = SchemaRegistry.fromSpec(document);
const resolve = (ref: string) => registry.resolveRef(ref)?.raw;

const VARIANTS = [
  { $ref: "#/components/schemas/Cat" },
  { $ref: "#/components/schemas/Dog" },
];

Deno.test("without mapping, the value is the name of a component schema", () => {
  const discriminator = { propertyName: "petType" };
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "Cat", resolve),
    0,
  );
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "Dog", resolve),
    1,
  );
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "Lizard", resolve),
    undefined,
    "a component that is not a variant",
  );
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "Cow", resolve),
    undefined,
  );
  assertEquals(discriminatingValues(discriminator, VARIANTS, resolve), [
    ["Cat"],
    ["Dog"],
  ]);
});

Deno.test("a mapping entry is a component name or a URI reference", () => {
  const discriminator = {
    propertyName: "petType",
    mapping: { cat: "Cat", dog: "#/components/schemas/Dog" },
  };
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "cat", resolve),
    0,
  );
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "dog", resolve),
    1,
  );
  // A value without an entry is still a component name.
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "Cat", resolve),
    0,
  );
  assertEquals(discriminatingValues(discriminator, VARIANTS, resolve), [
    ["cat", "Cat"],
    ["dog", "Dog"],
  ]);
});

Deno.test("a mapping entry for a component name takes precedence over the name", () => {
  const discriminator = { propertyName: "petType", mapping: { Cat: "Dog" } };
  assertEquals(
    discriminatedVariant(discriminator, VARIANTS, "Cat", resolve),
    1,
  );
  assertEquals(discriminatingValues(discriminator, VARIANTS, resolve), [
    [],
    ["Cat", "Dog"],
  ]);
});

Deno.test("an inline variant is not named by any value", () => {
  const variants = [{ type: "object" }, { $ref: "#/components/schemas/Dog" }];
  const discriminator = { propertyName: "petType" };
  assertEquals(
    discriminatedVariant(discriminator, variants, "Dog", resolve),
    1,
  );
  assertEquals(discriminatingValues(discriminator, variants, resolve), [
    [],
    ["Dog"],
  ]);
});

Deno.test("numbers and booleans are compared as strings, other values name nothing", () => {
  const variants = [{ $ref: "#/components/schemas/Cat" }];
  const discriminator = { propertyName: "kind", mapping: { "1": "Cat" } };
  assertEquals(discriminatedVariant(discriminator, variants, 1, resolve), 0);
  assertEquals(
    discriminatedVariant(discriminator, variants, { a: 1 }, resolve),
    undefined,
  );
  assertEquals(
    discriminatedVariant(discriminator, variants, null, resolve),
    undefined,
  );
});
