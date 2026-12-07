// Instagram publishing through the Facebook Graph API (Page token); port of instagram.py.
// Two steps: create a media "container", wait until its status is FINISHED, then publish it.
// Photos need a public link; Reels can use a link or send bytes (resumable upload).
import sharp from 'sharp';
import { type FetchFn, type GraphConfig, WorkflowError } from './facebook.ts';

export const CAPTION_LIMIT = 2200;
export const MAX_JPEG_BYTES = 8 * 1024 * 1024;
const MIN_RATIO = 4 / 5; // tallest allowed shape (width / height)
const MAX_RATIO = 1.91; // widest allowed shape
export const STATUSES = ['IN_PROGRESS', 'FINISHED', 'ERROR', 'EXPIRED', 'PUBLISHED'] as const;
export type ContainerStatus = (typeof STATUSES)[number];
export const STATS_METRICS = 'reach,views,saved,shares';

type Json = Record<string, any>;

const base = (c: GraphConfig) => `https://graph.facebook.com/${c.fbGraphVersion}`;

function userId(c: GraphConfig): string {
  if (!c.igUserId) throw new WorkflowError('Instagram account ID (IG_USER_ID) is not set.');
  return c.igUserId;
}

async function check(response: Response, what: string): Promise<Json> {
  if (!response.ok) {
    throw new WorkflowError(`Instagram ${what} failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as Json;
}

function post(fetchFn: FetchFn, url: string, init: RequestInit, timeoutMs = 60_000) {
  return fetchFn(url, { method: 'POST', ...init, signal: AbortSignal.timeout(timeoutMs) });
}

function get(fetchFn: FetchFn, url: string, params: Record<string, string>) {
  return fetchFn(`${url}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(60_000) });
}

async function create(c: GraphConfig, data: Record<string, string>, fetchFn: FetchFn): Promise<string> {
  const body = new URLSearchParams({ ...data, access_token: c.fbPageAccessToken });
  const result = await check(await post(fetchFn, `${base(c)}/${userId(c)}/media`, { body }), 'media container');
  if (!result.id) throw new WorkflowError('Instagram media container failed: no container ID returned.');
  return String(result.id);
}

/** Create a photo container from a public JPEG link. Returns the container ID. */
export function createPhotoContainer(c: GraphConfig, imageUrl: string, caption: string, fetchFn: FetchFn = fetch) {
  return create(c, { image_url: imageUrl, caption }, fetchFn);
}

/** Create a Reel container. With videoUrl, Instagram fetches the video; without it, it waits for uploadVideo(). */
export function createReelContainer(c: GraphConfig, caption: string, videoUrl?: string | null, fetchFn: FetchFn = fetch) {
  const data: Record<string, string> = { media_type: 'REELS', caption };
  if (videoUrl) data.video_url = videoUrl;
  else data.upload_type = 'resumable';
  return create(c, data, fetchFn);
}

/** Send the video bytes for a resumable Reel container in one request. */
export async function uploadVideo(c: GraphConfig, containerId: string, video: Uint8Array, fetchFn: FetchFn = fetch) {
  const response = await post(
    fetchFn,
    `https://rupload.facebook.com/ig-api-upload/${c.fbGraphVersion}/${containerId}`,
    {
      headers: { Authorization: `OAuth ${c.fbPageAccessToken}`, offset: '0', file_size: String(video.byteLength) },
      body: Buffer.from(video),
    },
    300_000,
  );
  return check(response, 'video upload');
}

/** Create a resumable Reel container and upload the bytes. Returns the container ID. */
export async function createReelFromBytes(c: GraphConfig, caption: string, video: Uint8Array, fetchFn: FetchFn = fetch) {
  const id = await createReelContainer(c, caption, null, fetchFn);
  await uploadVideo(c, id, video, fetchFn);
  return id;
}

export async function containerStatus(c: GraphConfig, containerId: string, fetchFn: FetchFn = fetch): Promise<ContainerStatus> {
  const response = await get(fetchFn, `${base(c)}/${containerId}`, {
    fields: 'status_code',
    access_token: c.fbPageAccessToken,
  });
  const status = (await check(response, 'status check')).status_code;
  if (!(STATUSES as readonly unknown[]).includes(status)) {
    throw new WorkflowError(`Instagram status check failed: unknown status ${JSON.stringify(status)}.`);
  }
  return status as ContainerStatus;
}

/** Publish a FINISHED container. Returns the Instagram media ID. */
export async function publishContainer(c: GraphConfig, containerId: string, fetchFn: FetchFn = fetch) {
  const body = new URLSearchParams({ creation_id: containerId, access_token: c.fbPageAccessToken });
  const result = await check(await post(fetchFn, `${base(c)}/${userId(c)}/media_publish`, { body }), 'publish');
  if (!result.id) throw new WorkflowError('Instagram publish failed: no media ID returned.');
  return String(result.id);
}

/** The public link of a published post, if Instagram gives one. */
export async function permalink(c: GraphConfig, mediaId: string, fetchFn: FetchFn = fetch): Promise<string | null> {
  const response = await get(fetchFn, `${base(c)}/${mediaId}`, { fields: 'permalink', access_token: c.fbPageAccessToken });
  return ((await check(response, 'permalink')).permalink as string | undefined) ?? null;
}

/** Read a published post back: its id, public link and publish time. */
export async function mediaInfo(c: GraphConfig, mediaId: string, fetchFn: FetchFn = fetch): Promise<{ id: string; permalink: string | null; timestamp: string | null }> {
  const response = await get(fetchFn, `${base(c)}/${mediaId}`, { fields: 'id,permalink,timestamp', access_token: c.fbPageAccessToken });
  const body = await check(response, 'media read-back');
  if (!body.id) throw new WorkflowError('Instagram read-back returned no post.');
  return { id: String(body.id), permalink: (body.permalink as string | undefined) ?? null, timestamp: (body.timestamp as string | undefined) ?? null };
}

/** Make a photo Instagram accepts: JPEG, shape between 4:5 and 1.91:1 (padded with white, never cropped), under 8 MB. */
export async function prepareJpeg(input: Uint8Array): Promise<Buffer> {
  let flat: { data: Buffer; info: { width: number; height: number } };
  try {
    flat = await sharp(input).rotate().flatten({ background: '#ffffff' }).png().toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new WorkflowError('Instagram photo could not be read as an image.');
  }
  const { width, height } = flat.info;
  const ratio = width / height;
  let newWidth = width;
  let newHeight = height;
  if (ratio < MIN_RATIO) newWidth = Math.ceil((height * 4) / 5);
  else if (ratio > MAX_RATIO) newHeight = Math.ceil((width * 100) / 191);

  let current = flat.data; // PNG
  if (newWidth !== width || newHeight !== height) {
    const left = Math.floor((newWidth - width) / 2);
    const top = Math.floor((newHeight - height) / 2);
    current = await sharp(current)
      .extend({
        left,
        right: newWidth - width - left,
        top,
        bottom: newHeight - height - top,
        background: '#ffffff',
      })
      .png()
      .toBuffer();
  }
  let quality = 90;
  for (;;) {
    const data = await sharp(current).jpeg({ quality, mozjpeg: true }).toBuffer();
    if (data.length <= MAX_JPEG_BYTES) return data;
    if (quality > 50) {
      quality -= 10;
    } else {
      const meta = await sharp(current).metadata();
      current = await sharp(current)
        .resize(Math.max(1, Math.floor(((meta.width ?? 1) * 3) / 4)), Math.max(1, Math.floor(((meta.height ?? 1) * 3) / 4)))
        .png()
        .toBuffer();
    }
  }
}

/** Instagram refused the insights because instagram_manage_insights is missing. */
export class InsightsPermissionError extends WorkflowError {
  partial: Json;
  constructor(message: string, partial: Json) {
    super(message);
    this.name = 'InsightsPermissionError';
    this.partial = partial;
  }
}

/**
 * Likes, comments (media fields) and reach / views / saved / shares (insights) of one published post.
 * Throws InsightsPermissionError (with the likes and comments in `partial`) when insights need the permission.
 */
export async function mediaStats(c: GraphConfig, mediaId: string, fetchFn: FetchFn = fetch): Promise<Json> {
  const token = { access_token: c.fbPageAccessToken };
  const body = await check(
    await get(fetchFn, `${base(c)}/${mediaId}`, { ...token, fields: 'like_count,comments_count' }),
    'stats',
  );
  const stats: Json = { like_count: body.like_count ?? null, comments_count: body.comments_count ?? null };
  const response = await get(fetchFn, `${base(c)}/${mediaId}/insights`, { ...token, metric: STATS_METRICS });
  if (!response.ok) {
    const text = await response.text();
    if (
      (response.status === 400 || response.status === 403) &&
      (text.includes('instagram_manage_insights') || /"code": ?(10|200)\b/.test(text))
    ) {
      throw new InsightsPermissionError('Stats need the instagram_manage_insights permission', stats);
    }
    throw new WorkflowError(`Instagram insights failed (${response.status}): ${text}`);
  }
  const names = STATS_METRICS.split(',');
  for (const item of ((await response.json()) as Json).data ?? []) {
    const values = item.values?.length ? item.values : [{}];
    const value = item.total_value?.value ?? values[0]?.value;
    if (names.includes(item.name)) stats[item.name] = value;
  }
  return stats;
}
