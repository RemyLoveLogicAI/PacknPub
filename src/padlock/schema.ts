/**
 * A small, dependency-free JSON Schema subset used by `packnpub padlock`.
 *
 * It covers the keywords MCP tool schemas use in practice: type, properties,
 * required, additionalProperties (boolean), items, enum, const, minimum/maximum
 * (and exclusive forms), minLength/maxLength, pattern, minItems/maxItems,
 * anyOf/oneOf/allOf. Keywords it does not understand are ignored and reported,
 * so a report never claims to have checked more than it did.
 */

export type JsonSchema = Record<string, unknown>;

export const SUPPORTED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "anyOf",
  "oneOf",
  "allOf",
  "default",
  "examples",
  "format",
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  if (t === "number") return actual === "number" || actual === "integer";
  return actual === t;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** Stable JSON: object keys sorted, so equal values always serialise the same way. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isObject(value)) {
    // A null-prototype object keeps a "__proto__" key as an ordinary own property, so it is hashed too.
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}

/** Keywords in a schema (at any depth) that this validator does not check. */
export function unsupportedKeywords(schema: unknown, found = new Set<string>()): string[] {
  if (!isObject(schema)) return [...found].sort();
  for (const [k, v] of Object.entries(schema)) {
    if (!SUPPORTED_KEYWORDS.has(k)) found.add(k);
    if (k === "properties" && isObject(v)) for (const sub of Object.values(v)) unsupportedKeywords(sub, found);
    if ((k === "items" || k === "additionalProperties") && isObject(v)) unsupportedKeywords(v, found);
    if (k === "items" && Array.isArray(v)) found.add("items (tuple form)");
    if ((k === "anyOf" || k === "oneOf" || k === "allOf") && Array.isArray(v)) for (const sub of v) unsupportedKeywords(sub, found);
  }
  return [...found].sort();
}

/** Returns a list of human-readable errors; empty means the value matches. */
export function validate(value: unknown, schema: unknown, at = "$"): string[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${at}: no value is allowed here`];
  if (!isObject(schema)) return [];
  const errors: string[] = [];

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!types.some((t) => matchesType(value, t))) {
      return [`${at}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push(`${at}: not one of the allowed values`);
  }
  if ("const" in schema && !deepEqual(schema.const, value)) errors.push(`${at}: does not equal the declared const`);

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${at}: below minimum ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${at}: above maximum ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push(`${at}: not above exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push(`${at}: not below exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
  }
  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof schema.minLength === "number" && len < schema.minLength) errors.push(`${at}: shorter than minLength ${schema.minLength}`);
    if (typeof schema.maxLength === "number" && len > schema.maxLength) errors.push(`${at}: longer than maxLength ${schema.maxLength}`);
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern, "u").test(value)) errors.push(`${at}: does not match pattern`);
      } catch {
        errors.push(`${at}: schema pattern is not a valid regular expression`);
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${at}: fewer than minItems ${schema.minItems}`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${at}: more than maxItems ${schema.maxItems}`);
    if (schema.items !== undefined && !Array.isArray(schema.items)) {
      value.forEach((item, i) => errors.push(...validate(item, schema.items, `${at}[${i}]`)));
    }
  }
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const r of schema.required) if (typeof r === "string" && !(r in value)) errors.push(`${at}: missing required property "${r}"`);
    }
    for (const [k, v] of Object.entries(value)) {
      if (k in props) errors.push(...validate(v, props[k], `${at}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property "${k}"`);
      else if (isObject(schema.additionalProperties)) errors.push(...validate(v, schema.additionalProperties, `${at}.${k}`));
    }
  }
  if (Array.isArray(schema.allOf)) for (const sub of schema.allOf) errors.push(...validate(value, sub, at));
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => validate(value, sub, at).length === 0)) {
    errors.push(`${at}: matches none of anyOf`);
  }
  if (Array.isArray(schema.oneOf)) {
    const n = schema.oneOf.filter((sub) => validate(value, sub, at).length === 0).length;
    if (n !== 1) errors.push(`${at}: matches ${n} of oneOf (expected exactly 1)`);
  }
  return errors;
}

export class CannotGenerate extends Error {}

/** Deepest nesting of arrays/objects in a value, measured without recursion. */
export function nestingDepth(value: unknown): number {
  let max = 0;
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (typeof v !== "object" || v === null) continue;
    if (d + 1 > max) max = d + 1;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, d + 1]);
  }
  return max;
}

/** Schemas nested deeper than this are not checked, so a hostile schema can't exhaust the stack. */
export const MAX_SCHEMA_DEPTH = 64;

/** sampleValid, then a self-check: never hand back an input the schema itself would reject. */
export function sampleValidChecked(schema: unknown): unknown {
  const v = sampleValid(schema);
  const errors = validate(v, schema);
  if (errors.length > 0) throw new CannotGenerate(`built input does not satisfy the whole schema (${errors[0]})`);
  return v;
}

/**
 * Builds one value that should satisfy the schema, preferring the schema's own
 * examples/default/enum/const. Throws CannotGenerate when it can't do so honestly
 * (e.g. a pattern with no example) so the caller can skip instead of guessing.
 */
export function sampleValid(schema: unknown, at = "$"): unknown {
  if (schema === true || schema === undefined) return {};
  if (!isObject(schema)) throw new CannotGenerate(`${at}: schema is not an object`);
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  if ("default" in schema) return schema.default;
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) return sampleValid(schema.anyOf[0], at);
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return sampleValid(schema.oneOf[0], at);

  const t = Array.isArray(schema.type) ? schema.type.find((x) => x !== "null") : schema.type;
  switch (t) {
    case "object":
    case undefined: {
      if (t === undefined && !isObject(schema.properties)) throw new CannotGenerate(`${at}: no type declared`);
      const props = isObject(schema.properties) ? schema.properties : {};
      const out: Record<string, unknown> = {};
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      for (const r of required) {
        if (!(r in props)) throw new CannotGenerate(`${at}: required "${r}" has no declared schema`);
        out[r] = sampleValid(props[r], `${at}.${r}`);
      }
      return out;
    }
    case "string": {
      if (typeof schema.pattern === "string" || typeof schema.format === "string") {
        throw new CannotGenerate(`${at}: string with a pattern or format and no example`);
      }
      const min = typeof schema.minLength === "number" ? schema.minLength : 0;
      const max = typeof schema.maxLength === "number" ? schema.maxLength : Math.max(min, 8);
      return "padlock-probe".padEnd(min, "x").slice(0, Math.max(min, Math.min(max, 13)));
    }
    case "integer":
    case "number": {
      let v = 1;
      if (typeof schema.minimum === "number") v = Math.max(v, schema.minimum);
      if (typeof schema.exclusiveMinimum === "number") v = Math.max(v, schema.exclusiveMinimum + 1);
      if (typeof schema.maximum === "number") v = Math.min(v, schema.maximum);
      if (typeof schema.exclusiveMaximum === "number" && v >= schema.exclusiveMaximum) v = schema.exclusiveMaximum - 1;
      if (t === "integer") v = Math.ceil(v);
      if (validate(v, schema).length > 0) throw new CannotGenerate(`${at}: no simple number fits the bounds`);
      return v;
    }
    case "boolean":
      return true;
    case "null":
      return null;
    case "array": {
      const n = typeof schema.minItems === "number" ? schema.minItems : 0;
      return Array.from({ length: n }, (_, i) => sampleValid(schema.items, `${at}[${i}]`));
    }
    default:
      throw new CannotGenerate(`${at}: unsupported type ${String(t)}`);
  }
}

export interface InvalidCase {
  label: string;
  input: unknown;
}

/** Inputs that the declared input schema says must be rejected. Each one is checked against the schema first. */
export function sampleInvalid(schema: unknown, valid: unknown): InvalidCase[] {
  if (!isObject(schema)) return [];
  const cases: InvalidCase[] = [];
  const props = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  if (isObject(valid) && required.length > 0) {
    const r = required[0];
    const input = { ...valid };
    delete input[r];
    cases.push({ label: `missing required "${r}"`, input });
  }
  if (isObject(valid)) {
    for (const [k, sub] of Object.entries(props)) {
      if (!isObject(sub) || sub.type === undefined) continue;
      const wrong = typeOf(sampleWrongType(sub.type));
      const input = { ...valid, [k]: sampleWrongType(sub.type) };
      cases.push({ label: `"${k}" given ${/^[aeiou]/.test(wrong) ? "an" : "a"} ${wrong}`, input });
      break;
    }
  }
  return cases.filter((c) => validate(c.input, schema).length > 0);
}

function sampleWrongType(type: unknown): unknown {
  const types = Array.isArray(type) ? type : [type];
  if (!types.includes("string")) return "padlock-wrong-type";
  if (!types.includes("integer") && !types.includes("number")) return 12345;
  return { padlock: "wrong-type" };
}
