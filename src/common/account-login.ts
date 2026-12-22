import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * A customer's account login for a subscription order. It is stored only
 * encrypted (AES-256-GCM) and erased once the order is finished.
 */
export interface AccountLogin {
  email: string;
  password: string;
}

const VERSION = 'v1';

/**
 * The key comes from ACCOUNT_LOGIN_SECRET, or else from the Supabase
 * service key, so no new setting is needed. Changing it only affects
 * subscription orders still waiting to be sent.
 */
function key(): Buffer {
  const secret = process.env.ACCOUNT_LOGIN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (secret.length < 16) {
    throw new Error('No secret is set for encrypting account logins.');
  }
  return createHash('sha256').update(`seven-game-shop/account-login/${secret}`).digest();
}

export function canEncryptAccountLogins(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

export function encryptAccountLogin(login: AccountLogin): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ e: login.email, p: login.password }), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), body.toString('base64')].join('.');
}

export function decryptAccountLogin(value: string | null | undefined): AccountLogin | null {
  if (!value) return null;
  const [version, iv, tag, body] = value.split('.');
  if (version !== VERSION || !iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    const text = Buffer.concat([
      decipher.update(Buffer.from(body, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(text) as { e?: unknown; p?: unknown };
    if (typeof parsed.e !== 'string' || typeof parsed.p !== 'string') return null;
    return { email: parsed.e, password: parsed.p };
  } catch {
    return null;
  }
}

/** "jo***@gmail.com", for showing which account an order is for. */
export function maskEmail(email: string): string {
  const [user, domain] = email.split('@');
  if (!domain) return '***';
  return `${user.slice(0, 2)}***@${domain}`;
}
