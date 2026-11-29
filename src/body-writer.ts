/**
 * How Steady writes a response body in the media type it is sent as.
 *
 * A structured value (an object or an array) can be written faithfully in
 * JSON and in YAML, and in XML as the OpenAPI XML Object describes when the
 * schema names the root element (`writeXmlDocument`). Otherwise Steady has
 * no writer for it: it sends the value as JSON text and says so, on the
 * response and at startup (E1029), instead of "[object Object]". A string
 * is sent as it is, a number or boolean as its text.
 */

import { stringify as stringifyYaml } from "@std/yaml";
import { writeXmlDocument, type XmlResolve } from "@steady/openapi";
import {
  APPLICATION_JSON,
  essenceMatches,
  isJsonMediaType,
  isMediaRange,
  isXmlMediaType,
  isYamlMediaType,
  type MediaTypeEssence,
} from "./media-type.ts";

/** A content key that is a range JSON falls in: the full wildcard, application/... */
function coversJson(essence: MediaTypeEssence): boolean {
  return isMediaRange(essence) && essenceMatches(APPLICATION_JSON, essence);
}

/**
 * Whether Steady can write an object or an array in `essence`. A content
 * key that is a range JSON falls in is answered as application/json when
 * the client names no concrete type.
 */
export function writesStructured(essence: MediaTypeEssence): boolean {
  return isJsonMediaType(essence) || isYamlMediaType(essence) ||
    coversJson(essence);
}

/**
 * Order of the media types a client weighs alike: JSON (or a range answered
 * as JSON), then YAML, then XML, then the others.
 */
export function writerRank(essence: MediaTypeEssence): number {
  if (isJsonMediaType(essence) || coversJson(essence)) return 0;
  if (isYamlMediaType(essence)) return 1;
  if (isXmlMediaType(essence)) return 2;
  return 3;
}

/** What an XML body is written by: the media type's schema. */
export interface XmlSchema {
  schema: unknown;
  resolve: XmlResolve;
}

export interface WrittenBody {
  text: string;
  /** A structured value written as JSON text in a media type that is not JSON. */
  asJson: boolean;
}

/**
 * Write `body` in `essence` (null: no content type, written as JSON).
 * `xml` is the schema an XML body is written by. Throws what
 * JSON.stringify throws for a value it cannot write.
 */
export function writeBody(
  body: unknown,
  essence: MediaTypeEssence | null,
  xml?: XmlSchema,
): WrittenBody {
  if (essence === null || isJsonMediaType(essence)) {
    return { text: JSON.stringify(body, null, 2), asJson: false };
  }
  if (typeof body === "string") return { text: body, asJson: false };
  if (typeof body !== "object" || body === null) {
    return { text: String(body), asJson: false };
  }
  if (isYamlMediaType(essence)) {
    return { text: stringifyYaml(body), asJson: false };
  }
  if (isXmlMediaType(essence) && xml !== undefined) {
    const document = writeXmlDocument(body, xml.schema, xml.resolve);
    if (document !== undefined) return { text: document, asJson: false };
  }
  return { text: JSON.stringify(body, null, 2), asJson: true };
}
