import { runTransaction, type Database, type Prisma, type TransactionClient } from '@pulsedesk/db';
import { utcTimestamp } from '../../lib/sql-time.ts';
import { withTransactionRetry } from '../../lib/transactions.ts';
import type { SessionRow } from './session-view.ts';

/**
 * Everything here is scoped by the user ID of the authenticated session: every query filters
 * on it, so a session ID that belongs to someone else is indistinguishable from an unknown one.
 *
 * Concurrency (docs/architecture/auth-and-sessions.md §12): revocations and password changes
 * lock the **User row FOR UPDATE, then session rows**. Creating a session locks the same User
 * row first: sign-in FOR SHARE (re-checking the password hash it verified), rotation FOR KEY
 * SHARE. Either way it waits for a revocation or password change in progress, or that waits
 * for it — never a session that slips past "end all other sessions" or a password change.
 * With the user locked, the acting session is re-checked, so two devices ending each other's
 * sessions at once can't both succeed.
 */

/** "Active" exactly as the authenticate middleware decides it. */
export type ActiveWindow = {
  now: Date;
  /** Sessions last seen before this are idle-expired. */
  idleCutoff: Date;
};

const sessionRowSelect = {
  id: true,
  createdAt: true,
  lastSeenAt: true,
  expiresAt: true,
  ipAddress: true,
  userAgent: true,
} as const;

function activeWhere(window: ActiveWindow): Prisma.SessionWhereInput {
  return {
    revokedAt: null,
    expiresAt: { gt: window.now },
    lastSeenAt: { gte: window.idleCutoff },
  };
}

/** Result of ending one session. `not_found` covers another user's session too. */
export type RevokeOutcome = 'revoked' | 'already_ended' | 'current' | 'not_found' | 'acting_ended';

async function lockUser(tx: TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
}

/**
 * Whether the acting session is still active, holding its row FOR SHARE so a concurrent
 * sign-out of it waits until this transaction ends.
 */
async function actingSessionIsActive(
  tx: TransactionClient,
  userId: string,
  sessionId: string,
  window: ActiveWindow,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Session"
    WHERE "id" = ${sessionId}::uuid AND "userId" = ${userId}::uuid
      AND "revokedAt" IS NULL AND "expiresAt" > ${utcTimestamp(window.now)}
      AND "lastSeenAt" >= ${utcTimestamp(window.idleCutoff)}
    FOR SHARE`;
  return rows.length === 1;
}

export function createAccountRepository(db: Database) {
  return {
    /** Renames the user; the name is shown in every organization they belong to. */
    updateName(userId: string, name: string) {
      return db.user.update({
        where: { id: userId },
        data: { name },
        select: { id: true, name: true, email: true },
      });
    },

    /** One of the user's own sessions, if it is still active. */
    findActiveSession(userId: string, sessionId: string, window: ActiveWindow) {
      return db.session.findFirst({
        where: { id: sessionId, userId, ...activeWhere(window) },
        select: sessionRowSelect,
      });
    },

    /** The user's other active sessions, most recently active first, at most `take`. */
    listOtherActiveSessions(
      userId: string,
      excludeSessionId: string,
      window: ActiveWindow,
      take: number,
    ): Promise<SessionRow[]> {
      return db.session.findMany({
        where: { userId, id: { not: excludeSessionId }, ...activeWhere(window) },
        orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }],
        take,
        select: sessionRowSelect,
      });
    },

    /** Ends one of the user's sessions (never the acting one). */
    revokeSession(
      userId: string,
      actingSessionId: string,
      targetSessionId: string,
      window: ActiveWindow,
    ): Promise<RevokeOutcome> {
      return withTransactionRetry(() =>
        runTransaction(db, async (tx): Promise<RevokeOutcome> => {
          await lockUser(tx, userId);
          if (!(await actingSessionIsActive(tx, userId, actingSessionId, window))) {
            return 'acting_ended';
          }
          const target = await tx.session.findFirst({
            where: { id: targetSessionId, userId },
            select: { id: true },
          });
          if (!target) return 'not_found';
          if (target.id === actingSessionId) return 'current';

          const revoked = await tx.session.updateMany({
            where: { id: targetSessionId, userId, ...activeWhere(window) },
            data: { revokedAt: window.now },
          });
          return revoked.count === 1 ? 'revoked' : 'already_ended';
        }),
      );
    },

    /**
     * Ends every other active session of the user. `null` when the acting session itself
     * ended first (nothing is revoked then).
     */
    revokeOtherSessions(
      userId: string,
      actingSessionId: string,
      window: ActiveWindow,
    ): Promise<number | null> {
      return withTransactionRetry(() =>
        runTransaction(db, async (tx) => {
          await lockUser(tx, userId);
          if (!(await actingSessionIsActive(tx, userId, actingSessionId, window))) return null;
          const revoked = await tx.session.updateMany({
            where: { userId, id: { not: actingSessionId }, ...activeWhere(window) },
            data: { revokedAt: window.now },
          });
          return revoked.count;
        }),
      );
    },

    /** The stored password hash, for verification outside any transaction. */
    async findPasswordHash(userId: string): Promise<string | null> {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { passwordHash: true },
      });
      return user?.passwordHash ?? null;
    },

    /**
     * Sets a new password hash, revokes every other active session of the user and rotates
     * the acting session, all or nothing: either the password changed, every other session
     * ended and the replacement session exists, or nothing changed at all. A sign-in racing
     * this either finishes first (its session is revoked here) or sees the new hash and
     * fails (createSessionIfPasswordUnchanged), so no session made with the old password
     * survives.
     * Argon2 work happens before this is called, so no lock is held while hashing.
     *
     * Under the User row lock (the Phase 2 order: User, then sessions) it re-checks that
     * the acting session is still active and that the stored hash is still the one the
     * current password was verified against, so a concurrent sign-out, revocation or
     * password change wins cleanly instead of being overwritten.
     */
    changePassword(input: PasswordChange): Promise<PasswordChangeOutcome> {
      const { userId, actingSessionId, window } = input;
      return withTransactionRetry(() =>
        runTransaction(db, async (tx): Promise<PasswordChangeOutcome> => {
          await lockUser(tx, userId);
          if (!(await actingSessionIsActive(tx, userId, actingSessionId, window))) {
            return 'acting_ended';
          }
          const user = await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: { passwordHash: true },
          });
          if (user.passwordHash !== input.verifiedPasswordHash) return 'password_changed';

          await tx.user.update({
            where: { id: userId },
            data: { passwordHash: input.newPasswordHash },
          });
          // Every other session still marked active, including idle or expired ones that
          // haven't been cleaned up: nothing signed in with the old password stays valid.
          const others = await tx.session.updateMany({
            where: { userId, id: { not: actingSessionId }, revokedAt: null },
            data: { revokedAt: window.now },
          });
          const revoked = await tx.session.updateMany({
            where: { id: actingSessionId, userId, revokedAt: null },
            data: { revokedAt: window.now },
          });
          // Unreachable while the locks above hold; throwing rolls the password back.
          if (revoked.count !== 1) throw new Error('Acting session changed under lock');
          await tx.session.create({
            data: {
              ...input.replacement,
              userId,
              ipAddress: input.replacement.ipAddress ?? null,
              userAgent: input.replacement.userAgent ?? null,
            },
          });
          return { outcome: 'changed', revokedOtherSessions: others.count };
        }),
      );
    },
  };
}

export type PasswordChange = {
  userId: string;
  actingSessionId: string;
  window: ActiveWindow;
  /** The hash the current password was just verified against. */
  verifiedPasswordHash: string;
  newPasswordHash: string;
  /** The rotated session: same active organization and absolute expiry, new token hash. */
  replacement: {
    tokenHash: string;
    activeOrganizationId: string | null;
    expiresAt: Date;
    ipAddress: string | undefined;
    userAgent: string | undefined;
  };
};

/**
 * `acting_ended`: the session was signed out or revoked first. `password_changed`: another
 * request changed the password after this one verified it.
 */
export type PasswordChangeOutcome =
  { outcome: 'changed'; revokedOtherSessions: number } | 'acting_ended' | 'password_changed';

export type AccountRepository = ReturnType<typeof createAccountRepository>;
