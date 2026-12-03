import { UnauthenticatedError, ValidationError } from '../../http/errors.ts';
import { verifyPassword } from './password.ts';

/** Reads a user's stored password hash (the account repository's `findPasswordHash`). */
export type PasswordHashSource = { findPasswordHash(userId: string): Promise<string | null> };

/** Confirms the signed-in user's current password; throws when it doesn't match. */
export type ConfirmPassword = (userId: string, password: string) => Promise<void>;

/**
 * Re-authentication for sensitive organization actions (ownership transfer, deletion),
 * with the same Argon2id verification as sign-in. Run it before taking any lock: hashing is
 * slow. A wrong password is a 400 field error, never a 401 (that would read as "signed
 * out"); the route's failures-only limiter bounds guessing.
 */
export function createConfirmPassword(source: PasswordHashSource): ConfirmPassword {
  return async (userId, password) => {
    const passwordHash = await source.findPasswordHash(userId);
    if (passwordHash === null) throw new UnauthenticatedError();
    if (!(await verifyPassword(passwordHash, password))) {
      throw new ValidationError([{ path: 'body.currentPassword', message: 'Incorrect password' }]);
    }
  };
}
