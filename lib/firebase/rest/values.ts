// Firestore REST value codec, plus the `Timestamp` and `FieldValue` types
// that replace the ones previously imported from `firebase-admin/firestore`.
//
// The REST API represents every field as a tagged union ("Value"), e.g.
// { stringValue: "x" } / { integerValue: "5" } / { mapValue: { fields: … } },
// whereas the gRPC-based Admin SDK hid that behind plain JS values. These
// helpers translate in both directions so call sites keep reading and
// writing ordinary objects.

/**
 * Drop-in replacement for `firebase-admin/firestore`'s Timestamp.
 *
 * Decoded timestamp fields are returned as instances of this class, because
 * page code relies on `.toDate()` being present — several pages detect
 * timestamps structurally with `typeof v.toDate === "function"`.
 */
export class Timestamp {
  constructor(
    readonly seconds: number,
    readonly nanoseconds: number
  ) {}

  static now(): Timestamp {
    return Timestamp.fromMillis(Date.now());
  }

  static fromDate(date: Date): Timestamp {
    return Timestamp.fromMillis(date.getTime());
  }

  static fromMillis(millis: number): Timestamp {
    const seconds = Math.floor(millis / 1000);
    return new Timestamp(seconds, (millis - seconds * 1000) * 1e6);
  }

  toDate(): Date {
    return new Date(this.toMillis());
  }

  toMillis(): number {
    return this.seconds * 1000 + Math.round(this.nanoseconds / 1e6);
  }

  isEqual(other: Timestamp): boolean {
    return other instanceof Timestamp && other.seconds === this.seconds && other.nanoseconds === this.nanoseconds;
  }

  valueOf(): string {
    // Mirrors the Admin SDK: ordering a list of Timestamps sorts correctly.
    return `${String(this.seconds).padStart(12, "0")}.${String(this.nanoseconds).padStart(9, "0")}`;
  }

  toJSON(): { seconds: number; nanoseconds: number } {
    return { seconds: this.seconds, nanoseconds: this.nanoseconds };
  }

  toString(): string {
    return `Timestamp(seconds=${this.seconds}, nanoseconds=${this.nanoseconds})`;
  }

  /** RFC 3339, the wire format the REST API expects. */
  toRfc3339(): string {
    const millis = this.nanoseconds / 1e6;
    const base = new Date(this.seconds * 1000).toISOString().slice(0, -5);
    const fraction = String(Math.round(millis * 1e6)).padStart(9, "0");
    return `${base}.${fraction}Z`;
  }
}

type SentinelKind = "serverTimestamp" | "increment" | "arrayUnion" | "arrayRemove" | "delete";

/**
 * Drop-in replacement for `firebase-admin/firestore`'s FieldValue. These are
 * inert markers; `toWrites()` turns them into REST "field transforms" at
 * commit time, so they never reach the value encoder.
 */
export class FieldValue {
  private constructor(
    readonly _kind: SentinelKind,
    readonly _operand?: unknown
  ) {}

  static serverTimestamp(): FieldValue {
    return new FieldValue("serverTimestamp");
  }

  static increment(n: number): FieldValue {
    return new FieldValue("increment", n);
  }

  static arrayUnion(...elements: unknown[]): FieldValue {
    return new FieldValue("arrayUnion", elements);
  }

  static arrayRemove(...elements: unknown[]): FieldValue {
    return new FieldValue("arrayRemove", elements);
  }

  static delete(): FieldValue {
    return new FieldValue("delete");
  }

  isEqual(other: FieldValue): boolean {
    return other instanceof FieldValue && other._kind === this._kind && other._operand === this._operand;
  }
}

export type RestValue = Record<string, unknown>;

/** Encodes a plain JS value into a Firestore REST `Value`. */
export function encodeValue(value: unknown): RestValue {
  if (value === null || value === undefined) return { nullValue: null };

  if (value instanceof Timestamp) return { timestampValue: value.toRfc3339() };
  if (value instanceof Date) return { timestampValue: Timestamp.fromDate(value).toRfc3339() };

  if (value instanceof FieldValue) {
    throw new Error(
      "[firestore] A FieldValue sentinel reached the value encoder. Sentinels are only valid at the " +
        "top level of set()/update()/batch writes."
    );
  }

  switch (typeof value) {
    case "boolean":
      return { booleanValue: value };
    case "string":
      return { stringValue: value };
    case "number":
      // The REST API distinguishes 64-bit ints from doubles; the Admin SDK
      // picked integerValue for integral numbers, so match that to keep
      // stored types stable across the migration.
      return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
    case "bigint":
      return { integerValue: String(value) };
  }

  if (Array.isArray(value)) {
    return { arrayValue: value.length ? { values: value.map(encodeValue) } : {} };
  }

  if (value instanceof Uint8Array) {
    let binary = "";
    for (let i = 0; i < value.length; i += 1) binary += String.fromCharCode(value[i]);
    return { bytesValue: btoa(binary) };
  }

  if (typeof value === "object") {
    return { mapValue: { fields: encodeFields(value as Record<string, unknown>) } };
  }

  throw new Error(`[firestore] Unsupported value of type ${typeof value}`);
}

/** Encodes a document body, skipping `undefined` as the Admin SDK did. */
export function encodeFields(data: Record<string, unknown>): Record<string, RestValue> {
  const fields: Record<string, RestValue> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    fields[key] = encodeValue(value);
  }
  return fields;
}

/** Decodes a Firestore REST `Value` back into a plain JS value. */
export function decodeValue(value: RestValue | undefined): unknown {
  if (!value) return undefined;

  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue as boolean;
  if ("stringValue" in value) return value.stringValue as string;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("timestampValue" in value) return decodeTimestamp(value.timestampValue as string);
  if ("arrayValue" in value) {
    const values = (value.arrayValue as { values?: RestValue[] } | undefined)?.values ?? [];
    return values.map(decodeValue);
  }
  if ("mapValue" in value) {
    const fields = (value.mapValue as { fields?: Record<string, RestValue> } | undefined)?.fields ?? {};
    return decodeFields(fields);
  }
  if ("bytesValue" in value) {
    const binary = atob(value.bytesValue as string);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  if ("geoPointValue" in value) return value.geoPointValue;
  // A document reference. The Admin SDK returned a DocumentReference here;
  // this app never stores reference fields, so the resource path is the
  // most useful faithful stand-in.
  if ("referenceValue" in value) return value.referenceValue as string;

  return undefined;
}

export function decodeFields(fields: Record<string, RestValue> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    out[key] = decodeValue(value);
  }
  return out;
}

function decodeTimestamp(iso: string): Timestamp {
  const millis = Date.parse(iso);
  // Date.parse truncates to milliseconds; recover sub-millisecond digits
  // from the fractional part so round-tripping preserves nanoseconds.
  const fraction = /\.(\d+)Z?$/.exec(iso)?.[1] ?? "";
  const seconds = Math.floor(millis / 1000);
  const nanoseconds = fraction ? Number(fraction.padEnd(9, "0").slice(0, 9)) : 0;
  return new Timestamp(seconds, nanoseconds);
}
