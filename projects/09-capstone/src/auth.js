import { createHash, randomBytes } from 'node:crypto';

import { pool } from './store.js';

/**
 * WHO IS ASKING? Projects 07 and 08 both left this open: 07 trusted whoever started the
 * process, and 08 let anyone who could open the page approve spending.
 *
 *   staff   ask questions, see their own cases
 *   lead    also sees every case, and approves. But never their own.
 *
 * Everyone has one access key. Programs send it on every request. A browser swaps it once for
 * a session cookie, so page scripts never hold it.
 *
 * Only hashes are stored, so a leaked database doesn't leak working keys. A plain fast hash is
 * right for a long random key. It would be wrong for a password a person made up.
 */

const SESSION_HOURS = 12;
const hash = (secret) => createHash('sha256').update(secret).digest('hex');

export async function addUser({ name, role, key = `key_${randomBytes(24).toString('base64url')}`, dailyLimitUsd }) {
  await pool.query(
    `INSERT INTO users (id, role, key_hash, daily_limit_usd) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET role = $2, key_hash = $3, daily_limit_usd = $4`,
    [name, role, hash(key), dailyLimitUsd],
  );
  return key;
}

const userByKey = async (key) =>
  (await pool.query('SELECT id, role FROM users WHERE key_hash = $1', [hash(key)])).rows[0] ?? null;

/** @returns {Promise<string|null>} the session secret for the cookie */
export async function logIn(key) {
  const user = await userByKey(key);
  if (!user) return null;
  const secret = randomBytes(32).toString('base64url');
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
  await pool.query(
    'INSERT INTO sessions (id_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))',
    [hash(secret), user.id, SESSION_HOURS],
  );
  return secret;
}

const cookieOf = (req) => /(?:^|;\s*)session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
const bearerOf = (req) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];

export async function logOut(req) {
  const secret = cookieOf(req);
  if (secret) await pool.query('DELETE FROM sessions WHERE id_hash = $1', [hash(secret)]);
}

/** @returns {Promise<{id: string, role: 'staff'|'lead'}|null>} */
export async function whoIs(req, { allowCookie = true } = {}) {
  const key = bearerOf(req);
  if (key) return userByKey(key);
  const secret = allowCookie ? cookieOf(req) : null;
  if (!secret) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = $1 AND s.expires_at > now()`,
    [hash(secret)],
  );
  return rows[0] ?? null;
}

// HttpOnly: page scripts can't read it. SameSite=Strict: other websites can't make the browser
// send it. Secure: never over plain http, which demo mode on localhost has to relax.
export const sessionCookie = (secret, { secure }) =>
  `session=${secret ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${secret ? SESSION_HOURS * 3600 : 0}${secure ? '; Secure' : ''}`;
