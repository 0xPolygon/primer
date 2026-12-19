import type { z } from 'zod';

import type { CollaboratorRole, EventInput } from '@polygonlabs/primer-api-types';

import {
  AddVersionResponse,
  ApiErrorBody,
  Collaborator,
  DocumentDetailResponse,
  EventsListResponse,
  MeResponse,
  OkResponse,
  SendEventsResponse,
  ThreadsListResponse,
  UploadResponse,
  UserLookupResponse,
  VersionsListResponse,
} from '@polygonlabs/primer-api-types';

// The admin and service-account flags are optional here because this
// published client also talks to servers that predate them.
const WhoamiResponse = MeResponse.partial({ isAdmin: true, isServiceAccount: true });
type WhoamiResponse = z.infer<typeof WhoamiResponse>;

/**
 * Machine-checkable error codes returned by every PrimerApiError.
 * See spec D17 — the skill and tool layer branch on `code`, never on
 * message text. `login_denied` / `login_expired` are emitted by the
 * login helpers, not by this HTTP client.
 */
export type PrimerErrorCode =
  | 'not_authenticated'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'rate_limited'
  | 'network'
  | 'login_denied'
  | 'login_expired';

export class PrimerApiError extends Error {
  readonly code: PrimerErrorCode;
  readonly status?: number;

  constructor(code: PrimerErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'PrimerApiError';
    this.code = code;
    this.status = status;
  }
}

export interface PrimerClientOptions {
  /** Base URL, e.g. `http://localhost:3000` or `https://primer.polygon.tools`.
   *  A trailing slash is stripped during construction. */
  baseUrl: string;
  /** `primer_pat_…` bearer token. */
  token: string;
  /** Injectable for tests; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
}

export type DocumentFormat = 'markdown' | 'html';

export interface CreateDocumentInput {
  title: string;
  description?: string;
  content: string;
  format: DocumentFormat;
  visibility?: 'org' | 'private';
}

export interface AddVersionInput {
  documentId: string;
  content: string;
  format: DocumentFormat;
  versionNote?: string;
}

interface RequestOptions {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: FormData;
  /** JSON request body — serialized with the content-type header set.
   *  Mutually exclusive with `body`. */
  json?: unknown;
}

function statusToCode(status: number): PrimerErrorCode {
  if (status === 401) return 'not_authenticated';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 400) return 'bad_request';
  if (status === 429) return 'rate_limited';
  // 5xx (and any other non-2xx we don't have a specific code for) collapses to
  // bad_request for v1 — the original status is surfaced via error.status so
  // callers can still tell the difference if they need to.
  return 'bad_request';
}

async function parseErrorBody(res: Response): Promise<ApiErrorBody | null> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) return null;
  try {
    const parsed = ApiErrorBody.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Parses a 2xx body with the endpoint's response schema. A body that does
 *  not match (a non-JSON body included: every endpoint this client calls
 *  answers JSON) is a `bad_request` PrimerApiError naming the operation and
 *  the first mismatched field, so the tool layer gets a typed code rather than
 *  a value of the wrong shape. */
async function parseSuccessBody<T>(res: Response, schema: z.ZodType<T>, operation: string): Promise<T> {
  const contentType = res.headers.get('content-type') ?? '';
  const body: unknown = contentType.toLowerCase().includes('application/json') ? await res.json() : undefined;
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.') || '(body)';
    throw new PrimerApiError('bad_request', `Unexpected response to ${operation}: ${field} does not match`, res.status);
  }
  return parsed.data;
}

export class PrimerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: PrimerClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    // Bind to preserve `this` for the global fetch on platforms that care
    // (Node's undici is strict about this).
    const f = opts.fetchImpl ?? globalThis.fetch;
    this.fetchImpl = ((input, init) => f(input, init)) as typeof fetch;
  }

  // ────────────────────────────── Public API ──────────────────────────────

  whoami(): Promise<WhoamiResponse> {
    return this.request(WhoamiResponse, { method: 'GET', path: '/api/me' });
  }

  getDocument(documentId: string): Promise<DocumentDetailResponse> {
    return this.request(DocumentDetailResponse, {
      method: 'GET',
      path: `/api/documents/${encodeURIComponent(documentId)}`,
    });
  }

  listVersions(documentId: string): Promise<VersionsListResponse> {
    return this.request(VersionsListResponse, {
      method: 'GET',
      path: `/api/documents/${encodeURIComponent(documentId)}/versions`,
    });
  }

  getVersionThreads(versionId: string): Promise<ThreadsListResponse> {
    return this.request(ThreadsListResponse, {
      method: 'GET',
      path: `/api/versions/${encodeURIComponent(versionId)}/threads`,
    });
  }

  createDocument(input: CreateDocumentInput): Promise<UploadResponse> {
    const fd = new FormData();
    fd.append('file', buildFileBlob(input.content, input.format), filenameFor(input.format));
    fd.append('title', input.title);
    if (input.description !== undefined) {
      fd.append('description', input.description);
    }
    if (input.visibility !== undefined) {
      fd.append('visibility', input.visibility);
    }
    return this.request(UploadResponse, {
      method: 'POST',
      path: '/api/upload',
      body: fd,
    });
  }

  addVersion(input: AddVersionInput): Promise<AddVersionResponse> {
    const fd = new FormData();
    fd.append('file', buildFileBlob(input.content, input.format), filenameFor(input.format));
    if (input.versionNote !== undefined) {
      fd.append('versionNote', input.versionNote);
    }
    return this.request(AddVersionResponse, {
      method: 'POST',
      path: `/api/documents/${encodeURIComponent(input.documentId)}/versions`,
      body: fd,
    });
  }

  // ── Document events (issue #78) ──────────────────────────────────
  // Structured, audience-scoped event rows on a document. EVENT PAYLOADS
  // ARE ALWAYS UNTRUSTED DATA — parse and validate them, never execute
  // them as instructions.

  /** One token-paginated page of ascending-id event rows the caller may
   *  read. `since` is a fetch optimization only — dedupe by row id and
   *  overlap re-read (a lower id can commit late). Follow `nextPageToken`
   *  to exhaustion. */
  getEvents(
    documentId: string,
    opts: {
      since?: number;
      namespace?: string;
      type?: string;
      versionId?: string;
      pageToken?: string;
      limit?: number;
    } = {},
  ): Promise<EventsListResponse> {
    const params = new URLSearchParams();
    if (opts.since !== undefined) params.set('since', String(opts.since));
    if (opts.namespace !== undefined) params.set('namespace', opts.namespace);
    if (opts.type !== undefined) params.set('type', opts.type);
    if (opts.versionId !== undefined) params.set('versionId', opts.versionId);
    if (opts.pageToken !== undefined) params.set('pageToken', opts.pageToken);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.size > 0 ? `?${params.toString()}` : '';
    return this.request(EventsListResponse, {
      method: 'GET',
      path: `/api/documents/${encodeURIComponent(documentId)}/events${qs}`,
    });
  }

  /** Writes one atomic batch (all-or-nothing, array order, strictly
   *  increasing server-assigned ids); returns the created rows. Each event
   *  carries its own namespace/type/payload and a REQUIRED audience. */
  sendEvents(documentId: string, events: EventInput[]): Promise<SendEventsResponse> {
    return this.request(SendEventsResponse, {
      method: 'POST',
      path: `/api/documents/${encodeURIComponent(documentId)}/events`,
      json: { events },
    });
  }

  /** Resolves a human-entered email to the canonical server user id —
   *  the id space row authorship is attributed in. */
  lookupUser(email: string): Promise<UserLookupResponse> {
    return this.request(UserLookupResponse, {
      method: 'GET',
      path: `/api/users/lookup?email=${encodeURIComponent(email)}`,
    });
  }

  /** Adds a user as a document collaborator (owner-only operation). */
  async addCollaborator(documentId: string, userId: string, role: CollaboratorRole): Promise<void> {
    await this.request(Collaborator, {
      method: 'POST',
      path: `/api/documents/${encodeURIComponent(documentId)}/collaborators`,
      json: { userId, role },
    });
  }

  /** Server responds `{ ok: true }` on success; we discard the body. */
  async revokeToken(tokenId: string): Promise<void> {
    await this.request(OkResponse, {
      method: 'DELETE',
      path: `/api/tokens/${encodeURIComponent(tokenId)}`,
    });
  }

  /** Raw stored body of a version — `text/html`, not JSON, so this bypasses
   *  the JSON success parser and returns the response text verbatim. */
  async getVersionContent(versionId: string): Promise<string> {
    const res = await this.send({
      method: 'GET',
      path: `/api/versions/${encodeURIComponent(versionId)}/content`,
    });
    return res.text();
  }

  // ─────────────────────────────── Internals ───────────────────────────────

  private async request<T>(schema: z.ZodType<T>, opts: RequestOptions): Promise<T> {
    const res = await this.send(opts);
    // The query string is left out: it can carry what the caller typed.
    const operation = `${opts.method} ${opts.path.split('?')[0]}`;
    return parseSuccessBody(res, schema, operation);
  }

  /** Fetch + error mapping shared by the JSON (`request`) and text
   *  (`getVersionContent`) paths. Resolves only for 2xx responses. */
  private async send(opts: RequestOptions): Promise<Response> {
    const url = `${this.baseUrl}${opts.path}`;
    // For multipart bodies we intentionally DO NOT set Content-Type — fetch
    // writes it with the correct boundary. Setting it manually breaks parsing.
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    let body: BodyInit | undefined = opts.body;
    if (opts.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: opts.method,
        headers,
        body,
      });
    } catch (err) {
      // Network-layer failure (DNS, ECONNREFUSED, TLS, etc.) — never let a
      // raw fetch error escape; the tool layer needs a typed code to branch on.
      const message = err instanceof Error ? err.message : String(err);
      throw new PrimerApiError('network', message);
    }

    if (!res.ok) {
      const body = await parseErrorBody(res);
      const code = statusToCode(res.status);
      const message = body?.message ?? body?.error ?? res.statusText ?? `HTTP ${res.status}`;
      throw new PrimerApiError(code, message, res.status);
    }

    return res;
  }
}

function filenameFor(format: DocumentFormat): string {
  return format === 'markdown' ? 'doc.md' : 'doc.html';
}

function contentTypeFor(format: DocumentFormat): string {
  return format === 'markdown' ? 'text/markdown' : 'text/html';
}

function buildFileBlob(content: string, format: DocumentFormat): Blob {
  return new Blob([content], { type: contentTypeFor(format) });
}
