/**
 * The XML Object examples of OpenAPI 3.1.1 ("XML Object Examples") and the
 * `null` example of 3.2.0, as the oracle. Each 3.1.1 example shows one
 * property; here it is the only property of a component `Doc`, so the
 * document is `<Doc>` around the example's XML.
 */

import { assertEquals } from "@std/assert";
import { SchemaRegistry } from "@steady/json-schema";
import { parseFragmentPointer } from "@steady/json-pointer";
import { writeXmlDocument, type XmlResolve, xmlRootName } from "./xml.ts";

function resolverFor(document: unknown): XmlResolve {
  const registry = SchemaRegistry.fromSpec(document);
  return (ref) => {
    const target = registry.resolveRef(ref);
    if (target === undefined) return undefined;
    return { value: target.raw, path: parseFragmentPointer(target.pointer) };
  };
}

/** `value` written by component `Doc` with `properties`. */
function doc(properties: Record<string, unknown>, value: unknown): string {
  const document = {
    components: { schemas: { Doc: { type: "object", properties } } },
  };
  const written = writeXmlDocument(
    value,
    { $ref: "#/components/schemas/Doc" },
    resolverFor(document),
  );
  if (written === undefined) throw new Error("not written");
  return written;
}

/** The lines of the example's XML, under `<Doc>`. */
const inDoc = (...lines: string[]) =>
  ["<Doc>", ...lines.map((l) => `  ${l}`), "</Doc>", ""].join("\n");

Deno.test("No XML Element: a string property; an array is not wrapped", () => {
  assertEquals(
    doc({ animals: { type: "string" } }, { animals: "..." }),
    inDoc("<animals>...</animals>"),
  );
  assertEquals(
    doc(
      { animals: { type: "array", items: { type: "string" } } },
      { animals: ["...", "...", "..."] },
    ),
    inDoc(
      "<animals>...</animals>",
      "<animals>...</animals>",
      "<animals>...</animals>",
    ),
  );
});

Deno.test("XML Name Replacement", () => {
  assertEquals(
    doc({ animals: { type: "string", xml: { name: "animal" } } }, {
      animals: "...",
    }),
    inDoc("<animal>...</animal>"),
  );
});

Deno.test("XML Attribute, Prefix and Namespace: the root is named after the component", () => {
  const document = {
    components: {
      schemas: {
        Person: {
          type: "object",
          properties: {
            id: { type: "integer", format: "int32", xml: { attribute: true } },
            name: {
              type: "string",
              xml: {
                namespace: "https://example.com/schema/sample",
                prefix: "sample",
              },
            },
          },
        },
      },
    },
  };
  assertEquals(
    writeXmlDocument(
      { id: 123, name: "example" },
      { $ref: "#/components/schemas/Person" },
      resolverFor(document),
    ),
    [
      '<Person id="123">',
      '  <sample:name xmlns:sample="https://example.com/schema/sample">example</sample:name>',
      "</Person>",
      "",
    ].join("\n"),
  );
});

Deno.test("XML Arrays: item names, the external name, wrapping", () => {
  const value = { animals: ["value", "value"] };
  const items = (xml?: Record<string, unknown>) => ({
    type: "string",
    ...(xml ? { xml } : {}),
  });
  // Changing the element names
  assertEquals(
    doc(
      { animals: { type: "array", items: items({ name: "animal" }) } },
      value,
    ),
    inDoc("<animal>value</animal>", "<animal>value</animal>"),
  );
  // The external name field has no effect on the XML
  assertEquals(
    doc({
      animals: {
        type: "array",
        items: items({ name: "animal" }),
        xml: { name: "aliens" },
      },
    }, value),
    inDoc("<animal>value</animal>", "<animal>value</animal>"),
  );
  // Wrapped, no name: the same name inside and outside
  assertEquals(
    doc({
      animals: { type: "array", items: items(), xml: { wrapped: true } },
    }, value),
    inDoc(
      "<animals>",
      "  <animals>value</animals>",
      "  <animals>value</animals>",
      "</animals>",
    ),
  );
  // Wrapped, items named
  assertEquals(
    doc({
      animals: {
        type: "array",
        items: items({ name: "animal" }),
        xml: { wrapped: true },
      },
    }, value),
    inDoc(
      "<animals>",
      "  <animal>value</animal>",
      "  <animal>value</animal>",
      "</animals>",
    ),
  );
  // Both names
  assertEquals(
    doc({
      animals: {
        type: "array",
        items: items({ name: "animal" }),
        xml: { name: "aliens", wrapped: true },
      },
    }, value),
    inDoc(
      "<aliens>",
      "  <animal>value</animal>",
      "  <animal>value</animal>",
      "</aliens>",
    ),
  );
  // External name only
  assertEquals(
    doc({
      animals: {
        type: "array",
        items: items(),
        xml: { name: "aliens", wrapped: true },
      },
    }, value),
    inDoc(
      "<aliens>",
      "  <aliens>value</aliens>",
      "  <aliens>value</aliens>",
      "</aliens>",
    ),
  );
});

Deno.test("null (3.2.0): an element is empty and nil, an attribute is left out", () => {
  const document = {
    components: {
      schemas: {
        Product: {
          xml: { name: "product" },
          type: "object",
          properties: {
            count: { type: ["number", "null"], xml: { attribute: true } },
            rating: { type: "string", xml: { attribute: true } },
            description: { type: "string" },
            related: { type: ["object", "null"] },
          },
        },
      },
    },
  };
  const write = (value: unknown) =>
    writeXmlDocument(
      value,
      { $ref: "#/components/schemas/Product" },
      resolverFor(document),
    );
  // 3.2.0 shows `xsi:nil` without declaring the xsi prefix; the document
  // declares it on the root, so it is namespace-well-formed.
  assertEquals(
    write({ count: null, description: "Thing", related: null }),
    [
      '<product xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
      "  <description>Thing</description>",
      '  <related xsi:nil="true"/>',
      "</product>",
      "",
    ].join("\n"),
  );
  assertEquals(
    write({ count: 42, description: "Thing", related: {} }),
    [
      '<product count="42">',
      "  <description>Thing</description>",
      "  <related></related>",
      "</product>",
      "",
    ].join("\n"),
  );
});

Deno.test("a $ref property is named after the property; text is escaped", () => {
  const document = {
    components: {
      schemas: {
        Pet: {
          type: "object",
          properties: { owner: { $ref: "#/components/schemas/User" } },
        },
        User: { type: "object", properties: { name: { type: "string" } } },
      },
    },
  };
  assertEquals(
    writeXmlDocument(
      { owner: { name: "a < b & c" } },
      { $ref: "#/components/schemas/Pet" },
      resolverFor(document),
    ),
    [
      "<Pet>",
      "  <owner>",
      "    <name>a &lt; b &amp; c</name>",
      "  </owner>",
      "</Pet>",
      "",
    ].join("\n"),
  );
});

Deno.test("what cannot be written faithfully is not written", () => {
  const resolve = resolverFor({});
  // An inline root without a name.
  assertEquals(
    writeXmlDocument({ a: 1 }, { type: "object" }, resolve),
    undefined,
  );
  assertEquals(xmlRootName({ type: "object" }, resolve), undefined);
  // A root array that is not wrapped: several root elements.
  assertEquals(
    xmlRootName({ type: "array", xml: { name: "pets" } }, resolve),
    undefined,
  );
  // A key that is not an XML name.
  assertEquals(
    writeXmlDocument({ "a b": 1 }, { xml: { name: "doc" } }, resolve),
    undefined,
  );
  // A character XML 1.0 cannot carry.
  assertEquals(
    writeXmlDocument({ a: "\u0001" }, { xml: { name: "doc" } }, resolve),
    undefined,
  );
  // A wrapped, named root array is one element.
  assertEquals(
    writeXmlDocument(
      [1, 2],
      {
        type: "array",
        xml: { name: "ids", wrapped: true },
        items: { xml: { name: "id" } },
      },
      resolve,
    ),
    "<ids>\n  <id>1</id>\n  <id>2</id>\n</ids>\n",
  );
});
