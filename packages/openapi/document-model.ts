/**
 * The objects of an OpenAPI document, as data.
 *
 * `openapi.ts` declares the same objects as TypeScript types, for code that
 * reads a document whose shape is known. This table is for code that has
 * to find out what a value is from its position: the shape checks, the
 * reference index and the startup analysis. For every object it gives the
 * kind of each field:
 *
 * - `value`: data, never looked into (`example`, `default` inside schemas,
 *   `x-` extensions, descriptions, Link parameters)
 * - `schema`: a Schema Object; what is inside comes from `KEYWORDS` in
 *   `@steady/json-schema`
 * - `object`: another OpenAPI object; with `ref`, a Reference Object may
 *   stand in its place
 * - `reference`: a `$ref` field of the object itself (Path Item)
 * - `list` and `map` of any of these
 *
 * A key that is not a field is a patterned field when the object has one
 * (paths, response codes, callback expressions), an extension when it
 * starts with `x-`, and otherwise unknown and not looked into.
 *
 * The table covers OpenAPI 3.0 and 3.1. Fields of one version only are in
 * it too: a 3.0 document that uses `webhooks` is read the same way.
 */

import type { ValueRule } from "@steady/json-schema";

export type ObjectKind =
  | "OpenAPI"
  | "Info"
  | "Contact"
  | "License"
  | "Server"
  | "ServerVariable"
  | "Components"
  | "Paths"
  | "PathItem"
  | "Operation"
  | "ExternalDocumentation"
  | "Parameter"
  | "RequestBody"
  | "MediaType"
  | "Encoding"
  | "Responses"
  | "Response"
  | "Callback"
  | "Example"
  | "Link"
  | "Header"
  | "Tag"
  | "SecurityScheme"
  | "OAuthFlows"
  | "OAuthFlow";

/** What a reference may point at. */
export type ReferenceTarget = ObjectKind | "Schema";

export type Field =
  | { readonly kind: "value"; readonly rule?: ValueRule }
  | { readonly kind: "schema" }
  | { readonly kind: "object"; readonly of: ObjectKind; readonly ref: boolean }
  | { readonly kind: "reference"; readonly to: ReferenceTarget }
  | { readonly kind: "list"; readonly of: Field }
  | { readonly kind: "map"; readonly of: Field };

export interface ObjectModel {
  readonly fields: ReadonlyMap<string, Field>;
  /** The field of any other key that is not an extension. */
  readonly patterned?: Field;
}

/** HTTP methods a Path Item can hold. `query` is in OpenAPI 3.2. */
export const OPERATION_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
  "query",
] as const;

const isString = (v: unknown) => typeof v === "string";
const isBoolean = (v: unknown) => typeof v === "boolean";

const value: Field = { kind: "value" };
const string: Field = {
  kind: "value",
  rule: { check: isString, expected: "a string" },
};
const boolean: Field = {
  kind: "value",
  rule: { check: isBoolean, expected: "a boolean" },
};
const schema: Field = { kind: "schema" };
const object = (of: ObjectKind): Field => ({ kind: "object", of, ref: false });
const objectOrRef = (of: ObjectKind): Field => ({
  kind: "object",
  of,
  ref: true,
});
const list = (of: Field): Field => ({ kind: "list", of });
const map = (of: Field): Field => ({ kind: "map", of });

const model = (
  fields: Record<string, Field>,
  patterned?: Field,
): ObjectModel => ({ fields: new Map(Object.entries(fields)), patterned });

/** Fields shared by Parameter Objects and Header Objects. */
const PARAMETER_FIELDS: Record<string, Field> = {
  description: value,
  required: boolean,
  deprecated: value,
  allowEmptyValue: boolean,
  style: string,
  explode: boolean,
  allowReserved: boolean,
  schema,
  example: value,
  examples: map(objectOrRef("Example")),
  content: map(object("MediaType")),
};

const operations = Object.fromEntries(
  OPERATION_METHODS.map((method) => [method, object("Operation")]),
);

export const DOCUMENT_MODEL: Readonly<Record<ObjectKind, ObjectModel>> = {
  OpenAPI: model({
    openapi: value,
    info: object("Info"),
    jsonSchemaDialect: value,
    servers: list(object("Server")),
    paths: object("Paths"),
    webhooks: map(object("PathItem")),
    components: object("Components"),
    security: list(value),
    tags: list(object("Tag")),
    externalDocs: object("ExternalDocumentation"),
  }),
  Info: model({
    title: value,
    summary: value,
    description: value,
    termsOfService: value,
    contact: object("Contact"),
    license: object("License"),
    version: value,
  }),
  Contact: model({ name: value, url: value, email: value }),
  License: model({ name: value, identifier: value, url: value }),
  Server: model({
    url: value,
    description: value,
    variables: map(object("ServerVariable")),
  }),
  ServerVariable: model({ enum: value, default: value, description: value }),
  Components: model({
    schemas: map(schema),
    responses: map(objectOrRef("Response")),
    parameters: map(objectOrRef("Parameter")),
    examples: map(objectOrRef("Example")),
    requestBodies: map(objectOrRef("RequestBody")),
    headers: map(objectOrRef("Header")),
    securitySchemes: map(objectOrRef("SecurityScheme")),
    links: map(objectOrRef("Link")),
    callbacks: map(objectOrRef("Callback")),
    pathItems: map(object("PathItem")),
  }),
  Paths: model({}, object("PathItem")),
  PathItem: model({
    $ref: { kind: "reference", to: "PathItem" },
    summary: value,
    description: value,
    ...operations,
    servers: list(object("Server")),
    parameters: list(objectOrRef("Parameter")),
  }),
  Operation: model({
    tags: value,
    summary: value,
    description: value,
    externalDocs: object("ExternalDocumentation"),
    operationId: value,
    parameters: list(objectOrRef("Parameter")),
    requestBody: objectOrRef("RequestBody"),
    responses: object("Responses"),
    callbacks: map(objectOrRef("Callback")),
    deprecated: value,
    security: list(value),
    servers: list(object("Server")),
  }),
  ExternalDocumentation: model({ description: value, url: value }),
  Parameter: model({ name: value, in: value, ...PARAMETER_FIELDS }),
  RequestBody: model({
    description: value,
    content: map(object("MediaType")),
    required: boolean,
  }),
  MediaType: model({
    schema,
    example: value,
    examples: map(objectOrRef("Example")),
    encoding: map(object("Encoding")),
  }),
  Encoding: model({
    contentType: string,
    headers: map(objectOrRef("Header")),
    style: value,
    explode: value,
    allowReserved: value,
  }),
  Responses: model({}, objectOrRef("Response")),
  Response: model({
    description: value,
    headers: map(objectOrRef("Header")),
    content: map(object("MediaType")),
    links: map(objectOrRef("Link")),
  }),
  Callback: model({}, object("PathItem")),
  Example: model({
    summary: value,
    description: value,
    value,
    externalValue: value,
  }),
  Link: model({
    operationRef: value,
    operationId: value,
    parameters: value,
    requestBody: value,
    description: value,
    server: object("Server"),
  }),
  Header: model(PARAMETER_FIELDS),
  Tag: model({
    name: value,
    description: value,
    externalDocs: object("ExternalDocumentation"),
  }),
  SecurityScheme: model({
    type: value,
    description: value,
    name: value,
    in: value,
    scheme: value,
    bearerFormat: value,
    flows: object("OAuthFlows"),
    openIdConnectUrl: value,
  }),
  OAuthFlows: model({
    implicit: object("OAuthFlow"),
    password: object("OAuthFlow"),
    clientCredentials: object("OAuthFlow"),
    authorizationCode: object("OAuthFlow"),
  }),
  OAuthFlow: model({
    authorizationUrl: value,
    tokenUrl: value,
    refreshUrl: value,
    scopes: value,
  }),
};

/** The field of `key` in an object of `kind`, or undefined if not looked into. */
export function fieldOf(kind: ObjectKind, key: string): Field | undefined {
  const objectModel = DOCUMENT_MODEL[kind];
  const field = objectModel.fields.get(key);
  if (field !== undefined) return field;
  if (key.startsWith("x-")) return undefined;
  return objectModel.patterned;
}
