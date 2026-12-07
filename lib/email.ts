// Email alerts over Gmail (smtp.gmail.com:465, TLS) with a Gmail address and an app password.
// Never throws into the caller (returns ok or a plain error) and never logs or returns the password.
import nodemailer from 'nodemailer';
import { type Env } from './secrets.ts';

export interface EmailSettings { user: string; password: string; to: string }
export interface EmailMessage { subject: string; text: string }
export type EmailResult = { ok: true } | { ok: false; error: string };
/** The part of a nodemailer transport that is used (a fake one is passed in tests). */
export interface MailTransport {
  sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}
export type TransportFactory = (settings: { user: string; password: string }) => MailTransport;

const TIMEOUT_MS = 15000;

export const gmailTransport: TransportFactory = ({ user, password }) => nodemailer.createTransport({
  host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass: password },
  connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS,
});

/** The saved email settings, or null when the Gmail address or app password is missing. */
export function emailSettings(env: Env): EmailSettings | null {
  const user = String(env.GMAIL_ADDRESS ?? '').trim();
  const password = String(env.GMAIL_APP_PASSWORD ?? '').replace(/\s+/g, '');
  if (!user || !password) return null;
  return { user, password, to: String(env.ALERT_EMAIL_TO ?? '').trim() || user };
}

/** A short, plain reason. The real server text is kept, but the password is never included. */
export function explainEmailError(error: unknown, password = ''): string {
  const e = error as { code?: string; responseCode?: number; message?: string } | null;
  const raw = String(e?.message ?? error ?? '');
  let text: string;
  if (e?.code === 'EAUTH' || e?.responseCode === 535) text = 'Gmail refused the app password. Check the Gmail address and make a new app password.';
  else if (e?.code === 'ETIMEDOUT' || e?.code === 'ESOCKET' || e?.code === 'ECONNECTION' || e?.code === 'ENOTFOUND' || e?.code === 'ECONNREFUSED')
    text = `Could not reach Gmail (${e.code}).`;
  else text = raw.replace(/\s+/g, ' ').trim().slice(0, 300) || 'The email could not be sent.';
  return password ? text.split(password).join('***') : text;
}

export async function sendEmail(settings: EmailSettings | null, message: EmailMessage,
  makeTransport: TransportFactory = gmailTransport): Promise<EmailResult> {
  if (!settings) return { ok: false, error: 'Email is not set up. Save the Gmail address and app password first.' };
  try {
    await makeTransport({ user: settings.user, password: settings.password }).sendMail({
      from: settings.user, to: settings.to, subject: message.subject, text: message.text });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: explainEmailError(error, settings.password) };
  }
}

export const TEST_EMAIL: Record<'en' | 'he', EmailMessage> = {
  en: { subject: 'Alfred Studio: test email', text: 'This is a test email from your studio. Alerts about failed posts will arrive at this address.' },
  he: { subject: 'Alfred Studio: אימייל בדיקה', text: 'זהו אימייל בדיקה מהסטודיו. התראות על פוסטים שנכשלו יגיעו לכתובת הזו.' },
};

export async function sendTestEmail(env: Env, lang: 'en' | 'he' = 'en', makeTransport?: TransportFactory): Promise<EmailResult & { to?: string }> {
  const settings = emailSettings(env);
  const result = await sendEmail(settings, TEST_EMAIL[lang], makeTransport);
  return result.ok && settings ? { ...result, to: settings.to } : result;
}
