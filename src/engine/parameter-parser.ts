/**
 * Format-aware query parameter parsing.
 *
 * Called by the diagnostic engine per-parameter. Handles:
 * - Format resolution (auto -> concrete via style/explode)
 * - Wire encoding resolution (schema + formats -> encoding kind)
 * - Structural parsing (getArrayValues, parseObjectValue, parseNestedArrayValues)
 * - Deep coercion (string -> number/boolean at leaf level)
 *
 * The engine stays as orchestrator; this module does the parsing work.
 * Schema inspection and coercion are delegated to @steady/json-schema.
 */

import {
  coerceDeep,
  coerceScalar,
  effectiveProperties,
  isArraySchema,
  isObjectSchema,
} from "@steady/json-schema";
import type { Schema } from "@steady/json-schema";
import type { KeyValueSource } from "../param-format.ts";
import {
  getArrayValues,
  hasParamValue,
  parseFormEntries,
  parseNestedArrayValues,
  parseObjectValue,
  resolveArrayFormat,
  resolveObjectFormat,
  resolveParamEncoding,
} from "../param-format.ts";
import type { QueryArrayFormat, QueryObjectFormat } from "../types.ts";
import type { ResolvedParameter } from "./diagnostic-engine.ts";

// Re-export for consumers that import from this module
export {
  coerceDeep,
  coerceScalar,
  isArraySchema,
  isObjectSchema,
} from "@steady/json-schema";

// ── Public types ───────────────────────────────────────────────────

export interface ParsedParam {
  present: boolean;
  value?: unknown;
}

// ── Path parameter deserialization ─────────────────────────────────

/** A parameter's value as its style reads it, or why it cannot be read. */
export type Deserialized =
  | { ok: true; value: unknown }
  | { ok: false; reason: string };

/**
 * Deserialize a path parameter from its segment as the request sends it,
 * percent-encoded (`matchPathSegments` keeps the encoding).
 *
 * Path styles are RFC 6570 expansions (Parameter Object, Style Values):
 * `simple` (section 3.2.2), `label` (3.2.5) and `matrix` (3.2.7). Their
 * delimiters (`,` `.` `;` `=`) appear as is and a delimiter inside a value
 * is percent-encoded, so the segment is split first and each part decoded
 * after. The forms are those of the Style Examples table as 3.0.4 and
 * 3.1.1 give it (they correct the label cells of 3.0.3 and 3.1.0 to RFC
 * 6570); for `color`:
 *
 *   simple        blue   blue,black,brown       R,100,G,200,B,150
 *   simple  *     blue   blue,black,brown       R=100,G=200,B=150
 *   label         .blue  .blue,black,brown      .R,100,G,200,B,150
 *   label   *     .blue  .blue.black.brown      .R=100.G=200.B=150
 *   matrix        ;color=blue  ;color=blue,black,brown  ;color=R,100,G,200,B,150
 *   matrix  *     ;color=blue  ;color=blue;color=black;color=brown  ;R=100;G=200;B=150
 *
 * (`*`: explode.) A style the path does not allow is read as `simple`;
 * the startup analysis reports it.
 */
export function deserializePathParam(
  raw: string,
  param: ResolvedParameter,
): Deserialized {
  const schema = param.schema;
  const shape = !schema || typeof schema === "boolean"
    ? "scalar"
    : isArraySchema(schema)
    ? "array"
    : isObjectSchema(schema)
    ? "object"
    : "scalar";
  // "When style is form, the default value is true. For all other styles,
  // the default value is false." (explode)
  const explode = param.explode ?? false;
  const style = param.style ?? "simple";

  let read: Deserialized;
  try {
    switch (style) {
      case "label":
        read = readLabel(raw, shape, explode);
        break;
      case "matrix":
        read = readMatrix(raw, param.name, shape, explode);
        break;
      default:
        read = readSimple(raw, shape, explode);
    }
  } catch (error) {
    // A part that does not percent-decode. The router matches no template
    // for such a segment, so this is a value from another caller.
    if (!(error instanceof URIError)) throw error;
    return { ok: false, reason: "it is not valid percent-encoding" };
  }
  if (!read.ok || !schema || typeof schema === "boolean") return read;
  return {
    ok: true,
    value: shape === "scalar" && typeof read.value === "string"
      ? coerceScalar(read.value, schema)
      : coerceDeep(read.value, schema),
  };
}

type Shape = "scalar" | "array" | "object";

/** Split `text` at `delimiter`; nothing for the empty string. */
function split(text: string, delimiter: string): string[] {
  return text === "" ? [] : text.split(delimiter);
}

/** `["R", "100", "G", "200"]` to `{R: "100", G: "200"}`, each part decoded. */
function alternating(parts: readonly string[]): Record<string, string> {
  const object: Record<string, string> = Object.create(null);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i];
    const value = parts[i + 1];
    if (key !== undefined && value !== undefined) {
      object[decodeURIComponent(key)] = decodeURIComponent(value);
    }
  }
  return object;
}

/** `["R=100", "G=200"]` to `{R: "100", G: "200"}`, each part decoded. */
function pairs(parts: readonly string[]): Record<string, string> {
  const object: Record<string, string> = Object.create(null);
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    object[decodeURIComponent(part.slice(0, eq))] = decodeURIComponent(
      part.slice(eq + 1),
    );
  }
  return object;
}

/** A value of one shape read from the text after a style's prefix. */
function readValue(
  text: string,
  shape: Shape,
  itemDelimiter: string,
  pairDelimiter: string,
  explodedObject: boolean,
): Deserialized {
  switch (shape) {
    case "scalar":
      return { ok: true, value: decodeURIComponent(text) };
    case "array":
      return {
        ok: true,
        value: split(text, itemDelimiter).map((part) =>
          decodeURIComponent(part)
        ),
      };
    case "object":
      return {
        ok: true,
        value: explodedObject
          ? pairs(split(text, pairDelimiter))
          : alternating(split(text, itemDelimiter)),
      };
  }
}

function readSimple(raw: string, shape: Shape, explode: boolean): Deserialized {
  return readValue(raw, shape, ",", ",", explode);
}

function readLabel(raw: string, shape: Shape, explode: boolean): Deserialized {
  if (!raw.startsWith(".")) {
    return { ok: false, reason: 'a label value starts with "."' };
  }
  const delimiter = explode ? "." : ",";
  return readValue(raw.slice(1), shape, delimiter, ".", explode);
}

function readMatrix(
  raw: string,
  name: string,
  shape: Shape,
  explode: boolean,
): Deserialized {
  if (!raw.startsWith(";")) {
    return { ok: false, reason: 'a matrix value starts with ";"' };
  }
  const parts = raw.slice(1).split(";");

  // ;R=100;G=200;B=150
  if (explode && shape === "object") return { ok: true, value: pairs(parts) };

  // ;color=blue;color=black;color=brown
  if (explode && shape === "array") {
    const values: string[] = [];
    for (const part of parts) {
      const value = valueOfNamed(part, name);
      if (value === null) {
        return { ok: false, reason: `each part is ";${name}=<value>"` };
      }
      values.push(decodeURIComponent(value));
    }
    return { ok: true, value: values };
  }

  // ;color=blue, ;color=blue,black,brown, ;color=R,100,G,200,B,150
  const [only, ...rest] = parts;
  const value = only === undefined || rest.length > 0
    ? null
    : valueOfNamed(only, name);
  if (value === null) {
    return { ok: false, reason: `a matrix value is ";${name}=<value>"` };
  }
  return readValue(value, shape, ",", ",", false);
}

/**
 * The value of `name=value`, or "" for `name` alone (an empty value, RFC
 * 6570: "{;empty}" is ";empty"). Null when the part names something else.
 */
function valueOfNamed(part: string, name: string): string | null {
  const eq = part.indexOf("=");
  const partName = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
  if (partName !== name) return null;
  return eq === -1 ? "" : part.slice(eq + 1);
}

// ── Header and cookie parameter deserialization ────────────────────

/**
 * Deserialize a header or cookie parameter value.
 *
 * Headers have one style, `simple`; cookies `form`. Their values are not
 * percent-decoded: OpenAPI notes that RFC 6570's percent-encoding "is not
 * always appropriate" for them, and that `form` for cookies is
 * implementation-defined (3.1.1, Appendix D). Every major SDK generator
 * (OpenAPI Generator, Speakeasy, Swagger Codegen) joins header arrays with
 * ",", as HTTP lists are (RFC 9110, section 5.3).
 *
 *   Array  (any explode):    "blue,black,brown"
 *   Object (explode=false):  "R,100,G,200,B,150"
 *   Object (explode=true):   "R=100,G=200,B=150"
 *   Scalar:                  "blue"
 */
export function deserializeHeaderOrCookieParam(
  raw: string,
  param: ResolvedParameter,
): unknown {
  const schema = param.schema;
  if (!schema || typeof schema === "boolean") return raw;

  const isArray = isArraySchema(schema);
  const isObj = isObjectSchema(schema);

  if (!isArray && !isObj) return coerceScalar(raw, schema);

  // simple (header default): explode defaults to false
  // form (cookie default): explode defaults to true
  const style = param.style ?? (param.in === "cookie" ? "form" : "simple");
  const explode = param.explode ?? (style === "form");

  if (isArray) {
    const values = raw.split(",").map((s) => s.trim());
    return coerceDeep(values, schema);
  }

  // Object: explode=true means "R=100,G=200,B=150"
  if (explode) {
    const obj: Record<string, string> = Object.create(null);
    for (const segment of raw.split(",")) {
      const eqIdx = segment.indexOf("=");
      if (eqIdx !== -1) {
        obj[segment.slice(0, eqIdx).trim()] = segment.slice(eqIdx + 1).trim();
      }
    }
    return coerceDeep(obj, schema);
  }

  // Object: explode=false means "R,100,G,200,B,150" (alternating key,value)
  const parts = raw.split(",").map((s) => s.trim());
  const obj: Record<string, string> = Object.create(null);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i];
    const val = parts[i + 1];
    if (key !== undefined && val !== undefined) {
      obj[key] = val;
    }
  }
  return coerceDeep(obj, schema);
}

// ── Main parse function ────────────────────────────────────────────

/** Parse a single query parameter using format-aware logic. */
export function parseQueryParam(
  source: KeyValueSource,
  param: ResolvedParameter,
  queryArrayFormat: QueryArrayFormat,
  queryObjectFormat: QueryObjectFormat,
): ParsedParam {
  const schema = param.schema;

  // No schema or boolean schema: treat as simple scalar
  if (!schema || typeof schema === "boolean") {
    const raw = source.get(param.name);
    if (raw === null) return { present: false };
    return { present: true, value: raw };
  }

  const arrayFmt = resolveArrayFormat(
    queryArrayFormat,
    param.style,
    param.explode,
  );
  const objectFmt = resolveObjectFormat(
    queryObjectFormat,
    param.style,
    param.explode,
  );
  const encoding = resolveParamEncoding(schema, arrayFmt, objectFmt);

  // Flat objects need schema-aware presence checking (iterate property names)
  if (encoding.kind === "flat-object" && encoding.objectFmt === "flat") {
    const value = parseFlatObject(source, param.name, schema);
    const hasKeys = Object.keys(value).length > 0;
    if (!hasKeys) return { present: false };
    return { present: true, value: coerceDeep(value, schema) };
  }

  if (!hasParamValue(source, param.name, encoding)) {
    return { present: false };
  }

  switch (encoding.kind) {
    case "scalar": {
      const raw = source.get(param.name);
      if (raw === null) return { present: false };
      return { present: true, value: coerceScalar(raw, schema) };
    }

    case "flat-array": {
      const raw = getArrayValues(source, param.name, encoding.arrayFmt);
      return { present: true, value: coerceDeep(raw, schema) };
    }

    case "flat-object": {
      // flat-comma (flat is handled above)
      const value = parseObjectValue(source, param.name, encoding.objectFmt);
      return { present: true, value: coerceDeep(value, schema) };
    }

    case "nested": {
      if (encoding.objectFmt === "brackets") {
        const paramEntries: [string, string][] = [];
        const prefix = `${param.name}[`;
        for (const [key, value] of source.entries()) {
          if (key.startsWith(prefix)) paramEntries.push([key, value]);
        }
        if (paramEntries.length === 0) return { present: false };
        const wrapperSchema = {
          type: "object" as const,
          properties: { [param.name]: schema },
        };
        const tree = parseFormEntries(
          paramEntries,
          wrapperSchema,
          { array: "brackets", object: "brackets" },
        );
        return { present: true, value: tree[param.name] };
      }
      // Dots format: existing logic
      if (isArraySchema(schema)) {
        const items = parseNestedArrayValues(
          source,
          param.name,
        );
        return { present: true, value: coerceDeep(items, schema) };
      }
      const value = parseObjectValue(source, param.name, encoding.objectFmt);
      return { present: true, value: coerceDeep(value, schema) };
    }
  }
}

// ── Flat object helper ────────────────────────────────────────────

/**
 * Parse a flat-format object query parameter. Flat format encodes each
 * object property as a separate top-level query key (e.g., name=sam&age=30
 * for parameter "user" with properties {name, age}). Requires schema
 * properties to know which keys belong to this parameter.
 */
function parseFlatObject(
  source: KeyValueSource,
  name: string,
  schema: Schema,
): Record<string, unknown> {
  if (typeof schema === "boolean") return {};
  const props = effectiveProperties(schema);
  if (!props) {
    // No properties defined; try the single value
    const raw = source.get(name);
    if (raw !== null) {
      const result: Record<string, unknown> = Object.create(null);
      result[name] = raw;
      return result;
    }
    return {};
  }

  const result: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(props)) {
    const raw = source.get(key);
    if (raw !== null) {
      result[key] = raw;
    }
  }
  return result;
}

// ── Expected keys computation ──────────────────────────────────────

/**
 * Build the set of expected query keys for unknown-param detection.
 * Returns known exact keys and dynamic prefixes (for bracket/dot notation).
 */
export function getExpectedQueryKeys(
  params: ResolvedParameter[],
  queryArrayFormat: QueryArrayFormat,
  queryObjectFormat: QueryObjectFormat,
): { known: Set<string>; dynamicPrefixes: Set<string> } {
  const known = new Set<string>();
  const dynamicPrefixes = new Set<string>();

  for (const param of params) {
    if (param.in !== "query") continue;

    known.add(param.name);

    const schema = param.schema;
    if (!schema || typeof schema === "boolean") continue;

    const arrayFmt = resolveArrayFormat(
      queryArrayFormat,
      param.style,
      param.explode,
    );
    const objectFmt = resolveObjectFormat(
      queryObjectFormat,
      param.style,
      param.explode,
    );
    const encoding = resolveParamEncoding(schema, arrayFmt, objectFmt);

    switch (encoding.kind) {
      case "flat-array":
        if (encoding.arrayFmt === "brackets") {
          known.add(`${param.name}[]`);
        }
        break;

      case "flat-object":
        if (encoding.objectFmt === "flat") {
          const props = effectiveProperties(schema);
          if (props) {
            for (const key of Object.keys(props)) {
              known.add(key);
            }
          }
        }
        // flat-comma uses param name itself (already added)
        break;

      case "nested":
        if (encoding.objectFmt === "dots") {
          dynamicPrefixes.add(`${param.name}.`);
        } else {
          dynamicPrefixes.add(`${param.name}[`);
        }
        break;
    }
  }

  return { known, dynamicPrefixes };
}
