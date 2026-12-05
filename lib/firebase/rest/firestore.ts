// A Cloudflare-Workers-compatible Firestore client built on the Firestore
// REST API, exposing the slice of the `firebase-admin` Firestore surface
// this app uses so that call sites did not have to change.
//
// Supported: collection/doc/collectionGroup, get/set/update/delete/add,
// where/orderBy/limit/offset/select, count() aggregation, and WriteBatch,
// plus FieldValue sentinels and Timestamp (see ./values).
//
// Deliberately NOT implemented, because nothing in this app used them:
// transactions (runTransaction), realtime listeners (onSnapshot), cursors
// (startAfter/endBefore), and listCollections. They throw a clear error if
// called rather than silently misbehaving.

import { getAccessToken, getProjectId, invalidateAccessToken } from "./credentials";
import {
  FieldValue,
  Timestamp,
  decodeFields,
  encodeFields,
  encodeValue,
  type RestValue,
} from "./values";

const API_ROOT = "https://firestore.googleapis.com/v1";

/**
 * Mirrors `firebase-admin`'s DocumentData. The values are intentionally
 * `any`: the Admin SDK typed them that way, and call sites across the app
 * index into decoded documents directly (`data().total_amount + 1`), which
 * `unknown` would reject.
 */
export type DocumentData = Record<string, any>;

function databaseRoot(): string {
  return `projects/${getProjectId()}/databases/(default)/documents`;
}

export class FirestoreError extends Error {
  constructor(
    message: string,
    readonly status: string,
    readonly httpStatus: number
  ) {
    super(message);
    this.name = "FirestoreError";
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Return null instead of throwing when the API answers 404. */
  allowNotFound?: boolean;
}

async function request<T>(url: string, options: RequestOptions = {}, retrying = false): Promise<T | null> {
  const token = await getAccessToken();

  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  if (res.ok) return (await res.json()) as T;

  if (res.status === 404 && options.allowNotFound) return null;

  // A rejected token is the one failure worth an automatic retry: the
  // isolate may have cached a token that was revoked or clock-skewed.
  if (res.status === 401 && !retrying) {
    invalidateAccessToken();
    return request<T>(url, options, true);
  }

  const detail = await res.text().catch(() => "");
  let message = detail;
  let status = String(res.status);
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string; status?: string } };
    message = parsed.error?.message ?? detail;
    status = parsed.error?.status ?? status;
  } catch {
    // Non-JSON error body; keep the raw text.
  }
  throw new FirestoreError(`[firestore] ${message}`, status, res.status);
}

const AUTO_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 20-character random id, matching the Firestore SDKs' format. */
function autoId(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let id = "";
  for (let i = 0; i < bytes.length; i += 1) {
    // 248 is the largest multiple of 62 below 256; folding the rest back
    // keeps the distribution close to uniform.
    const byte = bytes[i];
    id += AUTO_ID_CHARS[(byte < 248 ? byte : byte % 248) % AUTO_ID_CHARS.length];
  }
  return id;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

interface RestWrite {
  update?: { name: string; fields: Record<string, RestValue> };
  updateMask?: { fieldPaths: string[] };
  updateTransforms?: Record<string, unknown>[];
  currentDocument?: { exists: boolean };
  delete?: string;
}

/** Quotes a field-path segment if it isn't a bare identifier. */
function escapeFieldPathSegment(segment: string): string {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(segment) ? segment : `\`${segment.replace(/[`\\]/g, "\\$&")}\``;
}

function escapeFieldPath(path: string): string {
  return path.split(".").map(escapeFieldPathSegment).join(".");
}

/** Writes `value` into `target` at a dotted path, creating maps as needed. */
function assignNested(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  let cursor = target;
  for (const segment of segments.slice(0, -1)) {
    const existing = cursor[segment];
    if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

function transformFor(fieldPath: string, sentinel: FieldValue): Record<string, unknown> {
  switch (sentinel._kind) {
    case "serverTimestamp":
      return { fieldPath, setToServerValue: "REQUEST_TIME" };
    case "increment":
      return { fieldPath, increment: encodeValue(sentinel._operand) };
    case "arrayUnion":
      return {
        fieldPath,
        appendMissingElements: { values: (sentinel._operand as unknown[]).map(encodeValue) },
      };
    case "arrayRemove":
      return {
        fieldPath,
        removeAllFromArray: { values: (sentinel._operand as unknown[]).map(encodeValue) },
      };
    default:
      throw new Error(`[firestore] FieldValue.${sentinel._kind}() has no field transform`);
  }
}

/**
 * Splits a write payload into plain fields and FieldValue transforms.
 *
 * `merge` distinguishes set() from update(): set() replaces the whole
 * document (no updateMask), while update() must touch only the named paths
 * and requires the document to already exist, as the Admin SDK did.
 */
function buildWrite(name: string, data: DocumentData, mode: "set" | "update"): RestWrite {
  const plain: Record<string, unknown> = {};
  const transforms: Record<string, unknown>[] = [];
  const maskPaths: string[] = [];

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;

    if (value instanceof FieldValue) {
      if (value._kind === "delete") {
        // Deleting a field is expressed by naming it in the mask and
        // omitting it from the body.
        maskPaths.push(escapeFieldPath(key));
        continue;
      }
      // Deliberately NOT added to updateMask. A path named in the mask but
      // absent from `fields` is DELETED by the server, and updateTransforms
      // run after that deletion — so masking a transform field made
      // increment() operate on a field that had just been removed
      // (1 + 4 came back as 4, not 5). The transform alone is the write.
      transforms.push(transformFor(escapeFieldPath(key), value));
      continue;
    }

    assignNested(plain, key, value);
    maskPaths.push(escapeFieldPath(key));
  }

  const write: RestWrite = {
    update: { name, fields: encodeFields(plain) },
  };

  if (transforms.length) write.updateTransforms = transforms;

  if (mode === "update") {
    write.updateMask = { fieldPaths: maskPaths };
    write.currentDocument = { exists: true };
  }

  return write;
}

async function commit(writes: RestWrite[]): Promise<void> {
  if (!writes.length) return;
  await request(`${API_ROOT}/${databaseRoot()}:commit`, {
    method: "POST",
    body: { writes },
  });
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

interface RestDocument {
  name: string;
  fields?: Record<string, RestValue>;
  createTime?: string;
  updateTime?: string;
}

export class DocumentSnapshot {
  constructor(
    readonly ref: DocumentReference,
    private readonly document: RestDocument | null
  ) {}

  get id(): string {
    return this.ref.id;
  }

  get exists(): boolean {
    return this.document !== null;
  }

  data(): DocumentData | undefined {
    if (!this.document) return undefined;
    return decodeFields(this.document.fields) as DocumentData;
  }

  get(fieldPath: string): unknown {
    let cursor: unknown = this.data();
    for (const segment of fieldPath.split(".")) {
      if (typeof cursor !== "object" || cursor === null) return undefined;
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    return cursor;
  }

  get createTime(): Timestamp | undefined {
    return this.document?.createTime ? Timestamp.fromDate(new Date(this.document.createTime)) : undefined;
  }

  get updateTime(): Timestamp | undefined {
    return this.document?.updateTime ? Timestamp.fromDate(new Date(this.document.updateTime)) : undefined;
  }
}

/** A snapshot from a query, which by construction always exists. */
export class QueryDocumentSnapshot extends DocumentSnapshot {
  override data(): DocumentData {
    return super.data() ?? {};
  }
}

export class QuerySnapshot {
  constructor(readonly docs: QueryDocumentSnapshot[]) {}

  get empty(): boolean {
    return this.docs.length === 0;
  }

  get size(): number {
    return this.docs.length;
  }

  forEach(callback: (doc: QueryDocumentSnapshot, index: number) => void): void {
    this.docs.forEach(callback);
  }
}

export class AggregateQuerySnapshot {
  constructor(private readonly count: number) {}

  data(): { count: number } {
    return { count: this.count };
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export type WhereFilterOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "array-contains"
  | "array-contains-any"
  | "in"
  | "not-in";

const OPERATORS: Record<WhereFilterOp, string> = {
  "==": "EQUAL",
  "!=": "NOT_EQUAL",
  "<": "LESS_THAN",
  "<=": "LESS_THAN_OR_EQUAL",
  ">": "GREATER_THAN",
  ">=": "GREATER_THAN_OR_EQUAL",
  "array-contains": "ARRAY_CONTAINS",
  "array-contains-any": "ARRAY_CONTAINS_ANY",
  in: "IN",
  "not-in": "NOT_IN",
};

const LIST_OPERATORS = new Set<WhereFilterOp>(["in", "not-in", "array-contains-any"]);

interface QueryState {
  /** Resource name of the parent of the collection being queried. */
  parent: string;
  collectionId: string;
  allDescendants: boolean;
  filters: Record<string, unknown>[];
  orderBy: { field: { fieldPath: string }; direction: string }[];
  limit?: number;
  offset?: number;
  select?: string[];
}

function buildStructuredQuery(state: QueryState): Record<string, unknown> {
  const { collectionId, allDescendants, filters, orderBy, limit, offset, select } = state;

  const query: Record<string, unknown> = {
    from: [{ collectionId, allDescendants }],
  };

  if (filters.length === 1) {
    query.where = filters[0];
  } else if (filters.length > 1) {
    query.where = { compositeFilter: { op: "AND", filters } };
  }

  if (orderBy.length) query.orderBy = orderBy;
  if (limit !== undefined) query.limit = limit;
  if (offset !== undefined) query.offset = offset;
  if (select) query.select = { fields: select.map((fieldPath) => ({ fieldPath })) };

  return query;
}

export class Query {
  constructor(
    protected readonly firestore: Firestore,
    protected readonly state: QueryState
  ) {}

  private extend(patch: Partial<QueryState>): Query {
    return new Query(this.firestore, { ...this.state, ...patch });
  }

  where(fieldPath: string, op: WhereFilterOp, value: unknown): Query {
    const field = { fieldPath: escapeFieldPath(fieldPath) };

    // Firestore expresses null/NaN comparisons as unary filters; sending
    // them as a field filter is rejected by the API.
    if (value === null && (op === "==" || op === "!=")) {
      return this.extend({
        filters: [...this.state.filters, { unaryFilter: { field, op: op === "==" ? "IS_NULL" : "IS_NOT_NULL" } }],
      });
    }
    if (typeof value === "number" && Number.isNaN(value) && (op === "==" || op === "!=")) {
      return this.extend({
        filters: [...this.state.filters, { unaryFilter: { field, op: op === "==" ? "IS_NAN" : "IS_NOT_NAN" } }],
      });
    }

    if (LIST_OPERATORS.has(op) && !Array.isArray(value)) {
      throw new Error(`[firestore] where(..., "${op}", ...) requires an array value`);
    }

    const encoded = LIST_OPERATORS.has(op)
      ? { arrayValue: { values: (value as unknown[]).map(encodeValue) } }
      : encodeValue(value);

    return this.extend({
      filters: [...this.state.filters, { fieldFilter: { field, op: OPERATORS[op], value: encoded } }],
    });
  }

  orderBy(fieldPath: string, direction: "asc" | "desc" = "asc"): Query {
    return this.extend({
      orderBy: [
        ...this.state.orderBy,
        {
          field: { fieldPath: escapeFieldPath(fieldPath) },
          direction: direction === "desc" ? "DESCENDING" : "ASCENDING",
        },
      ],
    });
  }

  limit(count: number): Query {
    return this.extend({ limit: count });
  }

  offset(count: number): Query {
    return this.extend({ offset: count });
  }

  /**
   * Projects only the named fields. With no arguments it selects just the
   * document name, which is how the app counts/lists ids cheaply.
   */
  select(...fieldPaths: string[]): Query {
    return this.extend({ select: fieldPaths.length ? fieldPaths.map(escapeFieldPath) : ["__name__"] });
  }

  count(): AggregateQuery {
    return new AggregateQuery(this.firestore, this.state);
  }

  async get(): Promise<QuerySnapshot> {
    const response = await request<{ document?: RestDocument; readTime?: string }[]>(
      `${API_ROOT}/${this.state.parent}:runQuery`,
      { method: "POST", body: { structuredQuery: buildStructuredQuery(this.state) } }
    );

    const docs: QueryDocumentSnapshot[] = [];
    for (const entry of response ?? []) {
      // Result streams include bookkeeping entries with no `document`
      // (e.g. the final readTime marker, or skipped-results entries).
      if (!entry.document) continue;
      const ref = this.firestore.docFromName(entry.document.name);
      docs.push(new QueryDocumentSnapshot(ref, entry.document));
    }
    return new QuerySnapshot(docs);
  }

  stream(): never {
    throw new Error("[firestore] Query.stream() is not implemented in the REST client");
  }

  onSnapshot(): never {
    throw new Error(
      "[firestore] onSnapshot() is not available server-side. Use the client SDK in the browser for realtime."
    );
  }

  startAfter(): never {
    throw new Error("[firestore] Query cursors are not implemented in the REST client");
  }
}

export class AggregateQuery {
  constructor(
    private readonly firestore: Firestore,
    private readonly state: QueryState
  ) {}

  async get(): Promise<AggregateQuerySnapshot> {
    const response = await request<{ result?: { aggregateFields?: Record<string, RestValue> } }[]>(
      `${API_ROOT}/${this.state.parent}:runAggregationQuery`,
      {
        method: "POST",
        body: {
          structuredAggregationQuery: {
            structuredQuery: buildStructuredQuery(this.state),
            aggregations: [{ alias: "count", count: {} }],
          },
        },
      }
    );

    const raw = response?.[0]?.result?.aggregateFields?.count;
    const count = raw && "integerValue" in raw ? Number(raw.integerValue) : 0;
    return new AggregateQuerySnapshot(count);
  }
}

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

export class DocumentReference {
  constructor(
    private readonly firestore: Firestore,
    /** Path relative to the database root, e.g. "users/abc". */
    readonly path: string
  ) {}

  get id(): string {
    return this.path.slice(this.path.lastIndexOf("/") + 1);
  }

  /** Full resource name used on the wire. */
  get name(): string {
    return `${databaseRoot()}/${this.path}`;
  }

  get parent(): CollectionReference {
    return new CollectionReference(this.firestore, this.path.slice(0, this.path.lastIndexOf("/")));
  }

  collection(collectionId: string): CollectionReference {
    return new CollectionReference(this.firestore, `${this.path}/${collectionId}`);
  }

  async get(): Promise<DocumentSnapshot> {
    const document = await request<RestDocument>(`${API_ROOT}/${this.name}`, { allowNotFound: true });
    return new DocumentSnapshot(this, document);
  }

  async set(data: DocumentData): Promise<void> {
    await commit([buildWrite(this.name, data, "set")]);
  }

  async update(data: DocumentData): Promise<void> {
    await commit([buildWrite(this.name, data, "update")]);
  }

  async delete(): Promise<void> {
    await commit([{ delete: this.name }]);
  }

  async create(data: DocumentData): Promise<void> {
    const write = buildWrite(this.name, data, "set");
    write.currentDocument = { exists: false };
    await commit([write]);
  }
}

export class CollectionReference extends Query {
  constructor(
    firestore: Firestore,
    /** Path relative to the database root, e.g. "users" or "users/abc/notifications". */
    readonly path: string
  ) {
    const lastSlash = path.lastIndexOf("/");
    const collectionId = path.slice(lastSlash + 1);
    const parentDocPath = lastSlash === -1 ? "" : path.slice(0, lastSlash);

    super(firestore, {
      // For a root collection the query parent is the database root; for a
      // subcollection it is the enclosing document.
      parent: parentDocPath ? `${databaseRoot()}/${parentDocPath}` : databaseRoot(),
      collectionId,
      allDescendants: false,
      filters: [],
      orderBy: [],
    });

  }

  get id(): string {
    return this.state.collectionId;
  }

  doc(documentId?: string): DocumentReference {
    return new DocumentReference(this.firestore, `${this.path}/${documentId ?? autoId()}`);
  }

  async add(data: DocumentData): Promise<DocumentReference> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

export class WriteBatch {
  private readonly writes: RestWrite[] = [];

  set(ref: DocumentReference, data: DocumentData): WriteBatch {
    this.writes.push(buildWrite(ref.name, data, "set"));
    return this;
  }

  update(ref: DocumentReference, data: DocumentData): WriteBatch {
    this.writes.push(buildWrite(ref.name, data, "update"));
    return this;
  }

  delete(ref: DocumentReference): WriteBatch {
    this.writes.push({ delete: ref.name });
    return this;
  }

  async commit(): Promise<void> {
    await commit(this.writes);
  }
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

export class Firestore {
  collection(path: string): CollectionReference {
    return new CollectionReference(this, path);
  }

  doc(path: string): DocumentReference {
    return new DocumentReference(this, path);
  }

  collectionGroup(collectionId: string): Query {
    return new Query(this, {
      parent: databaseRoot(),
      collectionId,
      allDescendants: true,
      filters: [],
      orderBy: [],
    });
  }

  batch(): WriteBatch {
    return new WriteBatch();
  }

  /** Builds a DocumentReference from a full resource name. */
  docFromName(name: string): DocumentReference {
    const marker = "/documents/";
    const index = name.indexOf(marker);
    return new DocumentReference(this, index === -1 ? name : name.slice(index + marker.length));
  }

  /**
   * Fetches many documents in a single round trip, like the Admin SDK's
   * getAll (which issued one BatchGetDocuments RPC).
   *
   * This must not be Promise.all(refs.map(r => r.get())): on Workers every
   * fetch is a counted subrequest, so an admin page resolving 52 artist
   * profiles burned 52 of them and tripped
   * "Too many subrequests by single Worker invocation". Via :batchGet the
   * same page costs one.
   *
   * Results come back unordered, so they are re-keyed by resource name to
   * preserve the caller's argument order - several pages zip the result
   * array positionally against their id list.
   */
  async getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    if (!refs.length) return [];

    const found = new Map<string, RestDocument | null>();

    // Chunked to keep each request well inside Firestore's per-call limits.
    const BATCH = 300;
    const unique = Array.from(new Set(refs.map((ref) => ref.name)));

    for (let i = 0; i < unique.length; i += BATCH) {
      const documents = unique.slice(i, i + BATCH);
      const response = await request<{ found?: RestDocument; missing?: string }[]>(
        `${API_ROOT}/${databaseRoot()}:batchGet`,
        { method: "POST", body: { documents } }
      );

      for (const entry of response ?? []) {
        if (entry.found) found.set(entry.found.name, entry.found);
        else if (entry.missing) found.set(entry.missing, null);
      }
    }

    return refs.map((ref) => new DocumentSnapshot(ref, found.get(ref.name) ?? null));
  }

  runTransaction(): never {
    throw new Error(
      "[firestore] runTransaction() is not implemented in the REST client. Use a WriteBatch for atomic writes."
    );
  }
}
