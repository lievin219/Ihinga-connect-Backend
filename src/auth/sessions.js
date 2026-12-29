import { randomUUID } from "node:crypto";
import { HttpError } from "./errors.js";
import { ACCESS_TOKEN_SECONDS, createOpaqueToken, hashOpaqueToken, signAccessToken } from "./tokens.js";

export const REFRESH_TOKEN_DAYS = 30;
/** Two tabs may refresh with the same token at once; within this window that is not treated as theft. */
const REUSE_GRACE_SECONDS = 30;

async function insertRefreshToken(db, userId, authVersion, familyId) {
  const { token, tokenHash } = createOpaqueToken();
  await db.query(
    `INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, auth_version, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(days => $6))`,
    [randomUUID(), userId, familyId, tokenHash, authVersion, REFRESH_TOKEN_DAYS],
  );
  return token;
}

/** The body returned by login, accept-invitation and refresh. */
export async function issueSession(db, user, publicUser, familyId = randomUUID()) {
  return {
    accessToken: signAccessToken(user.id, user.auth_version),
    tokenType: "Bearer",
    expiresIn: ACCESS_TOKEN_SECONDS,
    refreshToken: await insertRefreshToken(db, user.id, user.auth_version, familyId),
    refreshExpiresIn: REFRESH_TOKEN_DAYS * 24 * 60 * 60,
    user: publicUser(user),
  };
}

function requireRefreshToken(value) {
  if (typeof value !== "string" || value.length < 20 || value.length > 200) {
    throw new HttpError(400, "refreshToken is required.");
  }
  return value;
}

const invalid = () => new HttpError(401, "Your session has ended. Sign in again.");

/** Swaps a refresh token for a new access token and refresh token. Run inside a transaction. */
export async function rotateSession(client, rawToken, publicUser) {
  const tokenHash = hashOpaqueToken(requireRefreshToken(rawToken));
  const found = await client.query(
    `SELECT rt.*, (rt.replaced_at > NOW() - make_interval(secs => $2)) AS in_grace
     FROM refresh_tokens rt WHERE token_hash = $1 FOR UPDATE`,
    [tokenHash, REUSE_GRACE_SECONDS],
  );
  const row = found.rows[0];
  if (!row || row.revoked_at) {
    throw invalid();
  }
  if (row.replaced_at) {
    if (!row.in_grace) {
      // An old token came back: someone may have copied it. End every session in this family.
      await client.query("UPDATE refresh_tokens SET revoked_at = NOW() WHERE family_id = $1 AND revoked_at IS NULL", [row.family_id]);
      return { reused: true };
    }
    throw new HttpError(409, "This session was already renewed. Use the newest token.");
  }
  if (row.expires_at <= new Date()) {
    throw invalid();
  }

  const userResult = await client.query(
    `SELECT id, full_name, phone, email, district, sector, preferred_language, role,
            email_verified_at, created_at, auth_version
     FROM users WHERE id = $1 AND is_active = TRUE AND password_hash IS NOT NULL`,
    [row.user_id],
  );
  const user = userResult.rows[0];
  // A password reset or deactivation raises auth_version and ends existing sessions.
  if (!user || user.auth_version !== row.auth_version) {
    throw invalid();
  }

  await client.query("UPDATE refresh_tokens SET replaced_at = NOW() WHERE id = $1", [row.id]);
  return { session: await issueSession(client, user, publicUser, row.family_id) };
}

/** Signs out: ends the session family the token belongs to. Unknown tokens are ignored. */
export async function revokeSession(db, rawToken) {
  const tokenHash = hashOpaqueToken(requireRefreshToken(rawToken));
  await db.query(
    `UPDATE refresh_tokens SET revoked_at = NOW()
     WHERE revoked_at IS NULL AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
    [tokenHash],
  );
}
