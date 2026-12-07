// Facebook Graph API publishing (port of facebook.py). Plain fetch; tests pass a fake fetch.
export type FetchFn = typeof fetch;

/** The settings the Graph calls need. */
export interface GraphConfig {
  fbGraphVersion: string;
  fbPageAccessToken: string;
  fbPageId: string;
  igUserId?: string;
}

/** An expected failure with a message that is safe to show. */
export class WorkflowError extends Error {
  /** The HTTP status when Facebook answered with an error response. */
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'WorkflowError';
    this.status = status;
  }
}

/** Downloads a small picture and returns it as a data link, because the web page only allows its own pictures. */
async function pictureAsDataUrl(fetchFn: FetchFn, url: string): Promise<string | null> {
  try {
    if (!/^https:\/\//.test(url)) return null;
    const response = await fetchFn(url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!/^image\/(jpeg|png|gif|webp)$/.test(type)) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > 200_000) return null;
    return `data:${type};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

async function send(
  fetchFn: FetchFn,
  url: string,
  body: URLSearchParams | FormData,
  what: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const response = await fetchFn(url, { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new WorkflowError(`${what} failed (${response.status}): ${await response.text()}`, response.status);
  }
  return (await response.json()) as Record<string, unknown>;
}

/** Share the publisher's article/video and its Facebook link preview. */
export function postLinkToPage(config: GraphConfig, link: string, message: string, fetchFn: FetchFn = fetch) {
  return send(
    fetchFn,
    `https://graph.facebook.com/${config.fbGraphVersion}/${config.fbPageId}/feed`,
    new URLSearchParams({ message, link, access_token: config.fbPageAccessToken }),
    'Facebook post',
    60_000,
  );
}

/** Publish a photo post from raw bytes (used for images downloaded from Drive). */
export function postPhotoToPage(config: GraphConfig, image: Uint8Array, message: string, fetchFn: FetchFn = fetch) {
  const form = new FormData();
  form.set('message', message);
  form.set('access_token', config.fbPageAccessToken);
  form.set('source', new Blob([Buffer.from(image)]), 'image.jpg');
  return send(
    fetchFn,
    `https://graph.facebook.com/${config.fbGraphVersion}/${config.fbPageId}/photos`,
    form,
    'Facebook post',
    60_000,
  );
}

/** Publish a photo post by URL (question images live on Google's forms CDN). */
export function postPhotoUrlToPage(config: GraphConfig, imageUrl: string, message: string, fetchFn: FetchFn = fetch) {
  return send(
    fetchFn,
    `https://graph.facebook.com/${config.fbGraphVersion}/${config.fbPageId}/photos`,
    new URLSearchParams({ url: imageUrl, message, access_token: config.fbPageAccessToken }),
    'Facebook post',
    60_000,
  );
}

export function postVideoToPage(config: GraphConfig, video: Uint8Array, message: string, fetchFn: FetchFn = fetch) {
  const form = new FormData();
  form.set('description', message);
  form.set('access_token', config.fbPageAccessToken);
  form.set('source', new Blob([Buffer.from(video)]), 'video.mp4');
  return send(
    fetchFn,
    `https://graph-video.facebook.com/${config.fbGraphVersion}/${config.fbPageId}/videos`,
    form,
    'Facebook video post',
    300_000,
  );
}

// ---- The connection check (Settings > Check connection) ----
// Check the saved Facebook / Instagram token: is it valid, does it reach the Page, does it have the
// needed permissions, and is the Instagram account linked (port of studio/connection.py).
// The token is only sent to Facebook; it is never put in the result.

export const FACEBOOK_PERMISSIONS = ['pages_manage_posts', 'pages_read_engagement', 'pages_show_list'];
export const INSTAGRAM_PERMISSIONS = ['instagram_basic', 'instagram_content_publish'];
// Not needed to post; needed later to read post stats.
export const OPTIONAL_PERMISSIONS = ['instagram_manage_insights'];

type Json = Record<string, any>;

export interface Check {
  network: 'facebook' | 'instagram';
  id: string;
  ok: boolean | null;
  [extra: string]: unknown;
}
export interface ConnectionResult {
  checked_at: string;
  ok: boolean;
  checks: Check[];
}

/** A Graph request failed. Holds only the status and Facebook's error code, never the reply text. */
class GraphError extends Error {
  readonly status: number;
  readonly code: number | null;
  constructor(status: number, code: number | null = null) {
    super(`Facebook request failed (${status}, code ${code})`);
    this.status = status;
    this.code = code;
  }
}

async function graphGet(c: GraphConfig, fetchFn: FetchFn, path: string, params: Record<string, string>): Promise<Json> {
  const query = new URLSearchParams({ ...params, access_token: c.fbPageAccessToken });
  let response: Response;
  try {
    response = await fetchFn(`https://graph.facebook.com/${c.fbGraphVersion}/${path}?${query}`, {
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new GraphError(0);
  }
  let body: unknown = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  if (!response.ok || !isObject) {
    const code = isObject ? ((body as Json).error?.code ?? null) : null;
    throw new GraphError(response.status, code);
  }
  return body as Json;
}

// Like Python's isoformat(): no fraction when it is zero, "Z" for UTC.
const iso = (date: Date) => date.toISOString().replace('.000Z', 'Z');
const isoSeconds = (seconds: number) => iso(new Date(seconds * 1000));

const mk = (network: Check['network'], id: string, ok: boolean | null, extra: Json = {}): Check => ({
  network,
  id,
  ok,
  ...extra,
});

export async function checkConnection(
  config: GraphConfig,
  { now = new Date(), instagram = true, fetchFn = fetch }: { now?: Date; instagram?: boolean; fetchFn?: FetchFn } = {},
): Promise<ConnectionResult> {
  const pageId = String(config.fbPageId ?? '').trim();
  const igUserId = String(config.igUserId ?? '').trim();
  const checks: Check[] = [];
  let scopes: Set<string> | null = null;
  let page: Json | null = null;
  let info: Json = {};

  if (!config.fbPageAccessToken) {
    checks.push(mk('facebook', 'token_missing', false));
  } else {
    try {
      info = (await graphGet(config, fetchFn, 'debug_token', { input_token: config.fbPageAccessToken })).data ?? {};
    } catch {
      info = {};
    }
    const expires: number = info.expires_at || 0;
    const expired = !!expires && expires <= now.getTime() / 1000;
    if (info.is_valid && !expired) {
      checks.push(mk('facebook', 'token_valid', true, { expires_at: expires ? isoSeconds(expires) : null }));
      scopes = new Set(info.scopes ?? []);
    } else if (expired) {
      checks.push(mk('facebook', 'token_expired', false, { expires_at: isoSeconds(expires) }));
    } else {
      checks.push(mk('facebook', 'token_invalid', false));
    }
  }

  if (scopes !== null) {
    if (!pageId) {
      checks.push(mk('facebook', 'page_id_missing', false));
    } else {
      const kind = String(info.type ?? '').toUpperCase();
      let fields = 'id,name,picture.type(square)' + (instagram ? ',instagram_business_account' : '');
      if (kind === 'USER') fields += ',access_token';
      try {
        page = await graphGet(config, fetchFn, pageId, { fields });
      } catch {
        page = null;
      }
      let ok: boolean;
      if (kind === 'PAGE') ok = String(info.profile_id ?? '') === pageId && page !== null;
      else ok = page !== null && !!page.access_token; // A user token works only when Facebook gives it a Page token.
      if (page) delete page.access_token; // Never keep the Page token around.
      const picture = ok && page?.picture?.data?.url ? await pictureAsDataUrl(fetchFn, String(page.picture.data.url)) : null;
      checks.push(
        mk('facebook', ok ? 'page_access' : 'page_no_access', ok, {
          page_id: pageId,
          page_name: ok ? (page?.name ?? null) : null,
          ...(picture ? { page_picture: picture } : {}),
          token_type: kind.toLowerCase() || null,
        }),
      );
      if (!ok) page = null;
    }
  }

  const wanted: [Check['network'], string, boolean][] = FACEBOOK_PERMISSIONS.map((n) => ['facebook', n, false]);
  if (instagram) {
    for (const n of INSTAGRAM_PERMISSIONS) wanted.push(['instagram', n, false]);
    for (const n of OPTIONAL_PERMISSIONS) wanted.push(['instagram', n, true]);
  }
  for (const [network, name, optional] of wanted) {
    checks.push(mk(network, 'permission', scopes === null ? null : scopes.has(name), { permission: name, optional }));
  }

  if (instagram) {
    if (!igUserId) {
      checks.push(mk('instagram', 'ig_id_missing', false));
    } else if (page === null) {
      checks.push(mk('instagram', 'ig_skipped', null, { ig_user_id: igUserId }));
    } else {
      const linked = String(page.instagram_business_account?.id ?? '');
      if (!linked) checks.push(mk('instagram', 'ig_not_linked', false, { ig_user_id: igUserId }));
      else if (linked !== igUserId) {
        checks.push(mk('instagram', 'ig_mismatch', false, { ig_user_id: igUserId, linked_id: linked }));
      } else checks.push(mk('instagram', 'ig_linked', true, { ig_user_id: igUserId }));
    }
  } else {
    checks.push(mk('instagram', 'ig_unsupported', null));
  }

  const ok = checks.every((c) => c.optional || c.ok !== false);
  return { checked_at: iso(now), ok, checks };
}
