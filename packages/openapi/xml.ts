/**
 * A value written as an XML document, as the OpenAPI XML Object describes
 * (3.0.4 and 3.1.1, "XML Object"; 3.2.0 states the same rules "for
 * historical compatibility", and how `null` is written):
 *
 * - An object is an element. A property is a child element named after the
 *   property, or an attribute when its `xml.attribute` is true.
 * - `xml.name` replaces the name; `xml.prefix` and `xml.namespace` qualify
 *   it, and the namespace is declared on the element that uses it.
 * - An array is not an element of its own: its items are elements named
 *   after the property (or their own `xml.name`), unless `xml.wrapped` is
 *   true, when one element named after the array holds them.
 * - The root element is named by the root schema's `xml.name`, else after
 *   the component a `$ref` names. An inline root schema without a name has
 *   none ("an XML Object with a name field MUST be present", 3.2.0).
 * - `null`: an element is empty with `xsi:nil="true"` (the xsi namespace is
 *   declared on the root); an attribute is left out.
 *
 * Where the document cannot be written faithfully (no root name, several
 * root elements, a name that is not an XML name, a structured attribute, a
 * character XML 1.0 cannot carry), the result is undefined and the caller
 * writes something else and says so.
 */

import { isPlainObject, type PointerPath } from "@steady/json-pointer";

/** The schema a `$ref` names, and where it is. */
export type XmlResolve = (
  ref: string,
) => { value: unknown; path: PointerPath } | undefined;

const XSI = "http://www.w3.org/2001/XMLSchema-instance";

/** An XML Name without a colon (an NCName), in Unicode letters. */
const NCNAME = /^[\p{L}_][\p{L}\p{N}._\-·]*$/u;

/**
 * Whether `text` has a character XML 1.0 cannot carry, even escaped: a C0
 * control other than tab, line feed and carriage return, or U+FFFE, U+FFFF
 * (XML 1.0, section 2.2, Char).
 */
function hasNonXmlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return true;
    }
    if (code === 0xfffe || code === 0xffff) return true;
  }
  return false;
}

interface XmlFields {
  name?: string;
  namespace?: string;
  prefix?: string;
  attribute?: boolean;
  wrapped?: boolean;
}

function xmlFields(schema: unknown): XmlFields {
  if (!isPlainObject(schema) || !isPlainObject(schema.xml)) return {};
  const xml = schema.xml;
  return {
    name: typeof xml.name === "string" ? xml.name : undefined,
    namespace: typeof xml.namespace === "string" ? xml.namespace : undefined,
    prefix: typeof xml.prefix === "string" ? xml.prefix : undefined,
    attribute: xml.attribute === true,
    wrapped: xml.wrapped === true,
  };
}

/**
 * A schema as written and as it is after its `$ref`s: the XML fields of
 * both count, those written at the point of use first (3.1 allows fields
 * beside `$ref`), and the component the last `$ref` names, if any.
 */
interface Followed {
  schema: unknown;
  xml: XmlFields;
  component?: string;
}

function follow(written: unknown, resolve: XmlResolve): Followed {
  let schema = written;
  let xml = xmlFields(written);
  let component: string | undefined;
  for (let hops = 0; hops < 64; hops++) {
    if (!isPlainObject(schema) || typeof schema.$ref !== "string") break;
    const target = resolve(schema.$ref);
    if (target === undefined) return { schema: undefined, xml, component };
    const [first, second, name, ...rest] = target.path;
    component = first === "components" && second === "schemas" &&
        name !== undefined && rest.length === 0
      ? name
      : undefined;
    schema = target.value;
    const inner = xmlFields(schema);
    xml = {
      name: xml.name ?? inner.name,
      namespace: xml.namespace ?? inner.namespace,
      prefix: xml.prefix ?? inner.prefix,
      attribute: xml.attribute || inner.attribute,
      wrapped: xml.wrapped || inner.wrapped,
    };
  }
  return { schema, xml, component };
}

/**
 * The schema of a property of `schema`: in its `properties`, or in those of
 * its `allOf`, `oneOf` and `anyOf` members, through `$ref`.
 */
function propertySchema(
  schema: unknown,
  name: string,
  resolve: XmlResolve,
  depth = 0,
): unknown {
  if (depth > 32) return undefined;
  const resolved = follow(schema, resolve).schema;
  if (!isPlainObject(resolved)) return undefined;
  const properties = resolved.properties;
  if (isPlainObject(properties) && Object.hasOwn(properties, name)) {
    return properties[name];
  }
  for (const keyword of ["allOf", "oneOf", "anyOf"]) {
    const members = resolved[keyword];
    if (!Array.isArray(members)) continue;
    for (const member of members) {
      const found = propertySchema(member, name, resolve, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function itemsSchema(schema: unknown, resolve: XmlResolve): unknown {
  const resolved = follow(schema, resolve).schema;
  return isPlainObject(resolved) ? resolved.items : undefined;
}

/** Thrown inside the writer when the document cannot be written. */
class Unwritable extends Error {}

function qualified(local: string, fields: XmlFields): string {
  if (!NCNAME.test(local)) throw new Unwritable(`not an XML name: ${local}`);
  if (fields.prefix === undefined) return local;
  if (!NCNAME.test(fields.prefix)) {
    throw new Unwritable(`not an XML prefix: ${fields.prefix}`);
  }
  return `${fields.prefix}:${local}`;
}

/** The namespace declaration an element or attribute needs, if any. */
function declaration(fields: XmlFields): [string, string] | undefined {
  if (fields.namespace === undefined) return undefined;
  return [
    fields.prefix === undefined ? "xmlns" : `xmlns:${fields.prefix}`,
    fields.namespace,
  ];
}

function escapeText(text: string): string {
  if (hasNonXmlChar(text)) {
    throw new Unwritable("a character XML 1.0 cannot carry");
  }
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(
    ">",
    "&gt;",
  );
}

function escapeAttribute(text: string): string {
  return escapeText(text).replaceAll('"', "&quot;");
}

function scalarText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new Unwritable("a structured value where text is needed");
}

interface Writer {
  resolve: XmlResolve;
  usesNil: boolean;
}

/** One element, with its children, as indented lines. */
function element(
  value: unknown,
  schema: unknown,
  name: string,
  fields: XmlFields,
  writer: Writer,
  indent: string,
): string[] {
  const tag = qualified(name, fields);
  const attributes: [string, string][] = [];
  const declared = declaration(fields);
  if (declared) attributes.push(declared);

  if (value === null) {
    writer.usesNil = true;
    attributes.push(["xsi:nil", "true"]);
    return [`${indent}<${tag}${render(attributes)}/>`];
  }
  if (!isPlainObject(value)) {
    if (Array.isArray(value)) {
      throw new Unwritable("an array directly inside an array");
    }
    return [
      `${indent}<${tag}${render(attributes)}>${
        escapeText(scalarText(value))
      }</${tag}>`,
    ];
  }

  const children: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const written = propertySchema(schema, key, writer.resolve);
    const followed = follow(written, writer.resolve);
    if (followed.xml.attribute) {
      if (child === null || child === undefined) continue;
      const attributeName = qualified(followed.xml.name ?? key, followed.xml);
      const attributeDeclared = declaration(followed.xml);
      if (attributeDeclared && followed.xml.prefix !== undefined) {
        attributes.push(attributeDeclared);
      }
      attributes.push([attributeName, scalarText(child)]);
      continue;
    }
    children.push(
      ...member(child, written, key, writer, `${indent}  `),
    );
  }
  if (children.length === 0) {
    return [`${indent}<${tag}${render(attributes)}></${tag}>`];
  }
  return [
    `${indent}<${tag}${render(attributes)}>`,
    ...children,
    `${indent}</${tag}>`,
  ];
}

/**
 * A property's value (or the root's): an element, or for an array its
 * items, wrapped when the schema says so. `name` is the property name.
 */
function member(
  value: unknown,
  written: unknown,
  name: string,
  writer: Writer,
  indent: string,
): string[] {
  const followed = follow(written, writer.resolve);
  const ownName = followed.xml.name ?? name;
  if (!Array.isArray(value)) {
    return element(value, written, ownName, followed.xml, writer, indent);
  }
  // An array has no element of its own unless it is wrapped; then the
  // wrapper takes the array's name. An item takes its own name, else the
  // wrapper's when there is one, else the property's: the array's own
  // name "will be ignored" when it is not wrapped (3.1.1, "XML Arrays").
  const items = itemsSchema(written, writer.resolve);
  const itemFields = follow(items, writer.resolve).xml;
  const itemName = itemFields.name ?? (followed.xml.wrapped ? ownName : name);
  const inner = followed.xml.wrapped ? `${indent}  ` : indent;
  const lines = value.flatMap((item) =>
    element(item, items, itemName, itemFields, writer, inner)
  );
  if (!followed.xml.wrapped) return lines;
  const tag = qualified(ownName, followed.xml);
  const declared = declaration(followed.xml);
  const attributes = declared ? render([declared]) : "";
  if (lines.length === 0) return [`${indent}<${tag}${attributes}></${tag}>`];
  return [`${indent}<${tag}${attributes}>`, ...lines, `${indent}</${tag}>`];
}

function render(attributes: [string, string][]): string {
  return attributes.map(([name, value]) =>
    ` ${name}="${escapeAttribute(value)}"`
  )
    .join("");
}

/**
 * The name of the root element for `schema`: its `xml.name`, else the
 * component its `$ref` names. Undefined when it has none, or when the root
 * is an array that is not wrapped (its items would be several roots).
 */
export function xmlRootName(
  schema: unknown,
  resolve: XmlResolve,
): string | undefined {
  const followed = follow(schema, resolve);
  const name = followed.xml.name ?? followed.component;
  if (name === undefined) return undefined;
  const resolved = followed.schema;
  const isArray = isPlainObject(resolved) &&
    (resolved.type === "array" || resolved.items !== undefined);
  if (isArray && !followed.xml.wrapped) return undefined;
  return name;
}

/**
 * `value` as an XML document by `schema`, or undefined when it cannot be
 * written faithfully (see the module comment).
 */
export function writeXmlDocument(
  value: unknown,
  schema: unknown,
  resolve: XmlResolve,
): string | undefined {
  const name = xmlRootName(schema, resolve);
  if (name === undefined) return undefined;
  // An array value is one root element only when it is wrapped.
  if (Array.isArray(value) && !follow(schema, resolve).xml.wrapped) {
    return undefined;
  }
  const writer: Writer = { resolve, usesNil: false };
  let lines: string[];
  try {
    lines = member(value, schema, name, writer, "");
  } catch (error) {
    if (error instanceof Unwritable) return undefined;
    throw error;
  }
  const [first, ...rest] = lines;
  if (first === undefined) return undefined;
  const root = writer.usesNil
    ? first.replace(/^(<[^\s>/]+)/, `$1 xmlns:xsi="${XSI}"`)
    : first;
  return [root, ...rest].join("\n") + "\n";
}
