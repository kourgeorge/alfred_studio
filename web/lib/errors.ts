// Turns raw errors (server messages, network failures) into plain sentences that say what went wrong
// and what to do next. The raw text is kept as "details" for the Details toggle.
import { sourceMessage, t } from '../i18n/i18n.ts';

/** A failed call to the studio. `network` means the studio could not be reached (or answered with a broken page). */
export class ApiError extends Error {
  readonly status: number;
  readonly network: boolean;
  readonly detail: string;
  constructor(message: string, options: { status?: number; network?: boolean; detail?: string } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = options.status ?? 0;
    this.network = options.network ?? false;
    this.detail = options.detail ?? '';
  }
}

export interface Explained {
  /** The plain sentence(s) shown to the owner, already translated. */
  message: string;
  /** The technical text behind it, for the Details toggle. Empty when there is nothing more to show. */
  details: string;
  /** The studio could not be reached: trying again may work. */
  network: boolean;
}

const NETWORK_TEXT = /failed to fetch|networkerror|network request failed|load failed|fetch failed|econnrefused|econnreset|enotfound|socket hang up|network connection was lost|internet connection appears to be offline/i;

interface Rule { test: (text: string) => boolean; message: string }

// The first rule that matches wins. Messages are English keys: t() translates them.
// An empty message means the server text is already clear and is shown as it is.
const RULES: Rule[] = [
  { test: x => /will not be retried automatically|did not confirm this post|check instagram before|^save the .* then test the connection again/.test(x), message: '' },
  { test: x => /facebook/.test(x) && /(token|expired|code 190|oauth|invalid)/.test(x) && !/permission/.test(x),
    message: 'Facebook rejected the key. Check it in Settings → Connections, then try again.' },
  { test: x => /facebook/.test(x) && /(permission|code 10\b|code 200)/.test(x),
    message: 'Facebook did not allow this. Check the page permissions in Settings → Connections, then try again.' },
  { test: x => /instagram/.test(x) && /(token|expired|oauth|invalid)/.test(x),
    message: 'Instagram rejected the key. Check it in Settings → Connections, then try again.' },
  { test: x => /(openai|api key)/.test(x) && /(401|incorrect api key|invalid api key|invalid_api_key|unauthorized)/.test(x),
    message: 'OpenAI rejected the key. Check it in Settings → Connections, then try again.' },
  { test: x => /openai/.test(x) && /(429|rate limit|quota|insufficient)/.test(x),
    message: 'OpenAI is busy or out of credit. Wait a minute, then try again. If it keeps happening, check your OpenAI billing.' },
  { test: x => /(google|drive|service account)/.test(x) && /(403|401|permission|invalid_grant|not shared|access denied)/.test(x),
    message: 'Google Drive refused access. Check the Google settings in Settings → Connections, and that the folder is shared with the service account.' },
  { test: x => /timed out|timeout|took too long|etimedout/.test(x),
    message: 'A service took too long to answer. Wait a few minutes, then try again.' },
  { test: x => /the operation failed|could not complete this request|internal server error|bad gateway|service unavailable/.test(x),
    message: 'Something went wrong on the studio side. Try again in a moment. If it keeps happening, open Details and check your keys in Settings → Connections.' },
];

const rawText = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : error == null ? '' : String(error);

/** Is this a "could not reach the studio" failure (offline, server down, the call timed out)? */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof ApiError) return error.network;
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  return NETWORK_TEXT.test(rawText(error));
}

export function explainError(error: unknown): Explained {
  const raw = rawText(error).trim();
  const technical = error instanceof ApiError && error.detail ? error.detail : raw;
  if (isNetworkError(error)) {
    return { network: true, details: technical, message: t('Could not reach the studio. Check your internet connection, then try again.') };
  }
  if (!raw) return { network: false, details: '', message: t('Something went wrong. Please try again.') };
  const source = sourceMessage(raw);
  const lower = source.toLowerCase();
  for (const rule of RULES) {
    if (!rule.test(lower)) continue;
    if (!rule.message) break;
    return { network: false, details: technical, message: t(rule.message) };
  }
  return { network: false, details: '', message: t(source) };
}
