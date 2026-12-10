
export const DEFAULT_API_URL = 'https://vivid-api.vividoai.workers.dev';

export interface VividClientOptions {
  apiKey: string;
  apiUrl?: string;
  /** Injected for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Read a local file by absolute path. Provided by the stdio server (Node);
   *  absent on the remote server, where only URLs are accepted. */
  readLocal?: (path: string) => Promise<Uint8Array>;
}

export class VividApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** The whole error body — a 402 carries topupUrl / autoTopup / retry. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VividApiError';
  }
}

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  pagination?: { page: number; limit: number; total: number; totalPages: number };
}

/**
 * Thin, typed wrapper over the VIVID REST API. Every call authenticates with
 * the user's API key (Settings → API key on vividai.tv) via the X-API-Key
 * header — the same key the public API accepts, no JWT involved.
 */
export class VividClient {
  private readonly apiKey: string;
  readonly apiUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly readLocal?: (path: string) => Promise<Uint8Array>;
  /** assetId → signed download URL. Tokens live 7 days; a process never does. */
  private readonly linkCache = new Map<string, string>();

  constructor(opts: VividClientOptions) {
    if (!opts.apiKey) throw new Error('VIVID_API_KEY is required');
    this.apiKey = opts.apiKey;
    this.apiUrl = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
    // Bound wrapper: on Cloudflare Workers, calling the global fetch with `this`
    // set to the client throws "Illegal invocation".
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.readLocal = opts.readLocal;
  }

  /** Absolute URL for an API path (handy for download links in tool output). */
  url(path: string): string {
    if (/^https?:\/\//i.test(path)) return path; // already absolute (temp URLs, share links)
    return `${this.apiUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { 'X-API-Key': this.apiKey, Accept: 'application/json', ...extra };
  }

  async request<T>(method: string, path: string, body?: unknown, query?: Record<string, string | number | boolean | undefined>): Promise<{ data: T; pagination?: ApiEnvelope<T>['pagination'] }> {
    const url = new URL(this.url(path));
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const init: RequestInit = { method, headers: this.headers() };
    if (body instanceof FormData) {
      init.body = body;
    } else if (body !== undefined) {
      init.headers = this.headers({ 'Content-Type': 'application/json' });
      init.body = JSON.stringify(body);
    }
    const res = await this.fetchImpl(url, init);
    const text = await res.text();
    let json: ApiEnvelope<T> | undefined;
    try { json = JSON.parse(text) as ApiEnvelope<T>; } catch { /* non-JSON body */ }
    if (!res.ok || !json?.success) {
      const msg = json?.error ?? (text ? text.slice(0, 300) : `HTTP ${res.status}`);
      throw new VividApiError(msg, res.status, json?.code, json as Record<string, unknown> | undefined);
    }
    return { data: json.data as T, pagination: json.pagination };
  }

  get<T>(path: string, query?: Record<string, string | number | boolean | undefined>) {
    return this.request<T>('GET', path, undefined, query);
  }

  post<T>(path: string, body?: unknown) {
    return this.request<T>('POST', path, body);
  }

  patch<T>(path: string, body?: unknown) {
    return this.request<T>('PATCH', path, body);
  }

  /** POST expecting a plain-text body (SRT/VTT exports). JSON error envelopes are still surfaced. */
  async postText(path: string, body: unknown): Promise<string> {
    const res = await this.fetchImpl(this.url(path), {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json', Accept: '*/*' }),
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300) || `HTTP ${res.status}`;
      let code: string | undefined;
      try { const j = JSON.parse(text) as ApiEnvelope<unknown>; msg = j.error ?? msg; code = j.code; } catch { /* plain text */ }
      throw new VividApiError(msg, res.status, code);
    }
    return text;
  }

  /**
   * Browser-clickable download links for assets the account owns.
   *
   * `/api/assets/:id/download` authenticates with the X-API-Key header, so the
   * bare URL printed in a chat answers AUTH_REQUIRED the moment a human clicks
   * it (reported from the ChatGPT connector, 22/09/2026). The API mints
   * HMAC-signed, expiring URLs instead; on an older deployment without that
   * endpoint we fall back to the plain URL rather than lose the link.
   */
  async downloadLinks(assetIds: string[]): Promise<Map<string, string>> {
    const missing = [...new Set(assetIds)].filter((id) => id && !this.linkCache.has(id));
    if (missing.length) {
      try {
        const { data } = await this.post<{ links: Record<string, string> }>('/api/assets/links', { assetIds: missing });
        for (const [id, url] of Object.entries(data.links ?? {})) this.linkCache.set(id, url);
      } catch { /* older API, or asset not owned — fall back below */ }
    }
    return new Map(assetIds.map((id) => [id, this.linkCache.get(id) ?? this.url(`/api/assets/${id}/download`)]));
  }

  /** Single-asset shorthand for {@link downloadLinks}. */
  async downloadLink(assetId: string): Promise<string> {
    return (await this.downloadLinks([assetId])).get(assetId)!;
  }

  /** Raw binary GET (asset download). Returns bytes + content type. */
  async download(path: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    const res = await this.fetchImpl(this.url(path), { headers: this.headers({ Accept: '*/*' }) });
    if (!res.ok) throw new VividApiError(`Download failed: HTTP ${res.status}`, res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    return { bytes: buf, contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
  }

  /** Read a local file (absolute path) or fetch a URL into a Blob for multipart uploads. */
  async loadSource(source: string): Promise<{ blob: Blob; filename: string; contentType: string }> {
    let bytes: Uint8Array;
    let contentType: string;
    let filename: string;
    if (/^https?:\/\//i.test(source)) {
      // Many hosts (Wikimedia, several CDNs and shops) answer 403 to requests
      // without a User-Agent — the default from a Worker (audit 08/10/2026).
      const res = await this.fetchImpl(source, { headers: { 'User-Agent': SOURCE_USER_AGENT, Accept: '*/*' } });
      // Plain Error, not VividApiError: the refusal comes from that site, not
      // from VIVID, and the message must not say "VIVID API error".
      if (!res.ok) throw new Error(`Could not download ${source}: that site answered HTTP ${res.status}${res.status === 403 || res.status === 401 ? ' (it blocks server-side downloads — try another URL of the file)' : ''}.`);
      bytes = new Uint8Array(await res.arrayBuffer());
      contentType = res.headers.get('content-type')?.split(';')[0] ?? guessContentType(source);
      filename = basenameOf(new URL(source).pathname) || 'upload';
    } else {
      if (!this.readLocal) {
        throw new VividApiError(`Local file paths are not available on this server (${source}). Call vivid_upload_link: it returns an upload URL you can PUT the file to from a shell (curl -T) and a page where the user can drop the file, then the VIVID URLs to use. Do not publish the user's file on Drive, Dropbox or any other public host to get a URL.`, 400, 'local_path_unsupported');
      }
      bytes = await this.readLocal(source);
      contentType = guessContentType(source);
      filename = basenameOf(source);
    }
    // Node's Uint8Array is typed over ArrayBufferLike; Blob wants a plain ArrayBuffer view.
    return { blob: new Blob([bytes as unknown as ArrayBufferView<ArrayBuffer>], { type: contentType }), filename, contentType };
  }

  /**
   * Upload a local file or a remote URL to VIVID's temporary bucket and get
   * back a public URL usable as start frame / reference / audio input.
   */
  /** personCheck: the API refuses images showing a recognisable person (ChatGPT profile). */
  async tempUpload(source: string, opts: { personCheck?: boolean } = {}): Promise<{ url: string; key: string }> {
    const { blob, filename, contentType } = await this.loadSource(source);
    const form = new FormData();
    form.append('file', blob, filename);
    if (opts.personCheck) form.append('personCheck', '1');
    // Audio has its own endpoint (temp-upload only accepts images/videos).
    const endpoint = contentType.startsWith('audio/') ? '/api/ai/temp-audio-upload' : '/api/ai/temp-upload';
    const { data } = await this.post<{ url: string; key: string }>(endpoint, form);
    return data;
  }
}

export const SOURCE_USER_AGENT = 'Mozilla/5.0 (compatible; VIVID/1.0; +https://vividai.tv)';

/** Last path segment, for file names (pure — no node:path). */
export function basenameOf(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
}

export function guessContentType(name: string): string {
  const ext = name.toLowerCase().split('?')[0].split('.').pop() ?? '';
  const map: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function extensionFor(contentType: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
    'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a',
    'application/json': 'json', 'text/plain': 'txt',
  };
  return map[contentType.split(';')[0]] ?? 'bin';
}

/**
 * The file name with the extension of what the bytes really are. A PNG saved as
 * "photo.jpg" shows as a blank icon in Finder/QuickLook and confuses tools that
 * trust the extension, so a media extension that disagrees with the content type
 * is replaced; a missing one is added. Unknown types keep the name as asked.
 */
const MEDIA_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic', 'mp4', 'mov', 'qt', 'webm', 'mp3', 'wav', 'm4a', 'ogg', 'aac']);
export function fixExtension(name: string, contentType: string): string {
  const want = extensionFor(contentType);
  const m = /\.([a-z0-9]{2,4})$/i.exec(name);
  const have = m?.[1].toLowerCase();
  if (!have || !MEDIA_EXT.has(have)) return want === 'bin' ? name : `${name}.${want}`;
  if (want === 'bin' || want === 'json' || want === 'txt') return name;
  const same = have === want || (want === 'jpg' && have === 'jpeg') || (want === 'm4a' && have === 'mp4') || (want === 'mov' && have === 'qt');
  return same ? name : `${name.slice(0, -m![0].length)}.${want}`;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
