import {
  ACCOUNT_SESSION_LIST_LIMIT,
  PASSWORD_MIN_LENGTH,
  changePasswordRequestSchema,
  updateProfileRequestSchema,
  type AccountSession,
} from '@pulsedesk/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Globe, LogOut, Monitor, ShieldCheck, Smartphone } from 'lucide-react';
import { useRef, useState, type SubmitEvent } from 'react';
import { EmptyState, ErrorState, PageHeader } from '@/components/common/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Alert, Skeleton } from '@/components/ui/misc';
import {
  PasswordInput,
  describeAuthError,
  focusFirstInvalid,
  issuesByField,
} from '@/features/auth/form-helpers';
import { SESSION_QUERY_KEY, useSignedInUser } from '@/features/auth/session';
import { ApiError, fieldErrorsByName } from '@/lib/api-client';
import { formatDateTime, formatRelative } from '@/lib/format-time';
import {
  isSessionEnded,
  useAccountSessions,
  useChangePassword,
  useRevokeOtherSessions,
  useRevokeSession,
  useUpdateProfile,
} from './api';

/** A failed account request in words; a 401 means this browser was signed out. */
function accountErrorMessage(error: unknown): string {
  if (isSessionEnded(error)) return 'Your session has ended. Sign in again to continue.';
  return describeAuthError(error);
}

/** Re-checks the session; RequireAuth then sends a signed-out user to the sign-in page. */
function useSignInAgain() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
}

function SessionEndedAlert() {
  const signInAgain = useSignInAgain();
  return (
    <Alert
      tone="danger"
      title="Your session has ended"
      action={
        <Button size="sm" variant="secondary" onClick={signInAgain}>
          Sign in again
        </Button>
      }
    >
      You were signed out, possibly from another device. Nothing was changed.
    </Alert>
  );
}

// ───────────────────────── Profile ─────────────────────────

function ProfileCard() {
  const user = useSignedInUser();
  const update = useUpdateProfile();
  const formRef = useRef<HTMLFormElement>(null);
  const [name, setName] = useState(user.name);
  const [error, setError] = useState<string>();
  const unchanged = name.trim() === user.name;

  function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (update.isPending) return;
    const result = updateProfileRequestSchema.safeParse({ name });
    if (!result.success) {
      setError(issuesByField(result.error).name);
      requestAnimationFrame(() => focusFirstInvalid(formRef.current));
      return;
    }
    setError(undefined);
    // Nothing to save: no request.
    if (result.data.name === user.name) return;
    update.mutate(result.data, {
      onSuccess: (session) => setName(session.user.name),
      onError: (failure) => {
        if (failure instanceof ApiError && failure.fieldErrors.length > 0) {
          setError(fieldErrorsByName(failure).name);
          requestAnimationFrame(() => focusFirstInvalid(formRef.current));
        }
      },
    });
  }

  const serverFieldError = update.error instanceof ApiError && update.error.fieldErrors.length > 0;

  return (
    <Card aria-labelledby="account-profile-title">
      <CardHeader>
        <div>
          <CardTitle id="account-profile-title">Profile</CardTitle>
          <CardDescription>Your name appears in every organization you belong to.</CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        <form
          ref={formRef}
          aria-label="Profile"
          noValidate
          onSubmit={onSubmit}
          className="grid gap-4"
        >
          <Field label="Name" error={error} required>
            {(control) => (
              <Input
                {...control}
                autoComplete="name"
                maxLength={100}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(undefined);
                  update.reset();
                }}
                disabled={update.isPending}
              />
            )}
          </Field>
          <dl className="grid gap-1 text-sm sm:grid-cols-[8rem_1fr]">
            <dt className="text-muted-foreground">Email</dt>
            <dd className="min-w-0 break-all">{user.email}</dd>
          </dl>
          {update.isError &&
            !serverFieldError &&
            (isSessionEnded(update.error) ? (
              <SessionEndedAlert />
            ) : (
              <Alert tone="danger" title="Couldn’t save your name">
                {describeAuthError(update.error)}
              </Alert>
            ))}
          <div className="flex items-center gap-3">
            <Button type="submit" size="sm" loading={update.isPending} disabled={unchanged}>
              Save changes
            </Button>
            <span role="status" className="text-xs text-success-foreground">
              {update.isSuccess && unchanged && (
                <span className="inline-flex items-center gap-1">
                  <Check className="size-3.5" aria-hidden="true" />
                  Saved
                </span>
              )}
            </span>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ───────────────────────── Password ─────────────────────────

type PasswordFields = { currentPassword: string; newPassword: string; confirmPassword: string };
const EMPTY_PASSWORDS: PasswordFields = {
  currentPassword: '',
  newPassword: '',
  confirmPassword: '',
};

/** Client-side checks: the shared contract, plus confirmation and "not your email". */
function validatePasswords(values: PasswordFields, email: string) {
  const errors: Partial<Record<keyof PasswordFields, string>> = {};
  const parsed = changePasswordRequestSchema.safeParse({
    currentPassword: values.currentPassword,
    newPassword: values.newPassword,
  });
  if (!parsed.success) Object.assign(errors, issuesByField(parsed.error));
  if (!errors.newPassword && values.newPassword.trim().toLowerCase() === email) {
    errors.newPassword = 'Your password can’t be your email address';
  }
  if (values.confirmPassword === '') errors.confirmPassword = 'Confirm your new password';
  else if (values.confirmPassword !== values.newPassword) {
    errors.confirmPassword = 'Passwords don’t match';
  }
  return { errors, request: parsed.success ? parsed.data : undefined };
}

function newPasswordHint(length: number): string {
  if (length > 0 && length < PASSWORD_MIN_LENGTH) {
    const missing = PASSWORD_MIN_LENGTH - length;
    return `${missing} more ${missing === 1 ? 'character' : 'characters'} needed.`;
  }
  return `At least ${PASSWORD_MIN_LENGTH} characters. A long phrase is easy to remember and hard to guess.`;
}

/**
 * Passwords live only in this component's state: never in storage, the URL or logs. They
 * are cleared after a successful change, and the current one after it is refused.
 */
function PasswordCard() {
  const user = useSignedInUser();
  const change = useChangePassword();
  const formRef = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<PasswordFields>(EMPTY_PASSWORDS);
  const [errors, setErrors] = useState<Partial<Record<keyof PasswordFields, string>>>({});
  const [changed, setChanged] = useState(false);

  function set(field: keyof PasswordFields, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
    setChanged(false);
    if (change.isError) change.reset();
  }

  function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (change.isPending) return;
    const { errors: found, request } = validatePasswords(values, user.email);
    if (Object.keys(found).length > 0 || !request) {
      setErrors(found);
      requestAnimationFrame(() => focusFirstInvalid(formRef.current));
      return;
    }
    setErrors({});
    change.mutate(request, {
      onSuccess: () => {
        setValues(EMPTY_PASSWORDS);
        setChanged(true);
      },
      onError: (failure) => {
        if (failure instanceof ApiError && failure.fieldErrors.length > 0) {
          const byField = fieldErrorsByName(failure);
          setErrors(byField);
          if (byField.currentPassword)
            setValues((current) => ({ ...current, currentPassword: '' }));
          requestAnimationFrame(() => focusFirstInvalid(formRef.current));
        }
      },
    });
  }

  const serverFieldError = change.error instanceof ApiError && change.error.fieldErrors.length > 0;

  return (
    <Card aria-labelledby="account-password-title">
      <CardHeader>
        <div>
          <CardTitle id="account-password-title">Password</CardTitle>
          <CardDescription>
            You stay signed in on this device after changing it. Other devices stay signed in until
            you sign them out below.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        <form
          ref={formRef}
          aria-label="Change password"
          noValidate
          onSubmit={onSubmit}
          className="grid gap-4"
        >
          {/* Lets password managers associate the new password with this account. */}
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={user.email}
            readOnly
            hidden
          />
          <Field label="Current password" error={errors.currentPassword} required>
            {(control) => (
              <PasswordInput
                {...control}
                name="current-password"
                autoComplete="current-password"
                value={values.currentPassword}
                onChange={(e) => set('currentPassword', e.target.value)}
                disabled={change.isPending}
              />
            )}
          </Field>
          <Field
            label="New password"
            description={newPasswordHint(values.newPassword.length)}
            error={errors.newPassword}
            required
          >
            {(control) => (
              <PasswordInput
                {...control}
                name="new-password"
                autoComplete="new-password"
                value={values.newPassword}
                onChange={(e) => set('newPassword', e.target.value)}
                disabled={change.isPending}
              />
            )}
          </Field>
          <Field label="Confirm new password" error={errors.confirmPassword} required>
            {(control) => (
              <PasswordInput
                {...control}
                name="confirm-password"
                autoComplete="new-password"
                value={values.confirmPassword}
                onChange={(e) => set('confirmPassword', e.target.value)}
                disabled={change.isPending}
              />
            )}
          </Field>
          {change.isError &&
            !serverFieldError &&
            (isSessionEnded(change.error) ? (
              <SessionEndedAlert />
            ) : (
              <Alert tone="danger" title="Couldn’t change your password">
                {describeAuthError(change.error)}
              </Alert>
            ))}
          {changed && (
            <Alert tone="success" title="Password changed">
              You’re still signed in here. To sign out everywhere else, use “Sign out other
              sessions”.
            </Alert>
          )}
          <div>
            <Button type="submit" size="sm" loading={change.isPending}>
              Change password
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ───────────────────────── Sessions ─────────────────────────

/**
 * A value that stands alone in its cell ("Last active"), capitalized like the current
 * session's "Now": "now" → "Now", "yesterday" → "Yesterday"; "3 hr. ago" is unchanged.
 */
function sentenceStart(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

function DeviceIcon({ session }: { session: AccountSession }) {
  const Icon =
    session.userAgent === null
      ? Globe
      : /\b(iOS|iPadOS|Android)\b/.test(session.userAgent)
        ? Smartphone
        : Monitor;
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-sunken text-muted-foreground">
      <Icon className="size-4" aria-hidden="true" />
    </span>
  );
}

function SessionRow({ session }: { session: AccountSession }) {
  const revoke = useRevokeSession();
  const [confirming, setConfirming] = useState(false);
  const device = session.userAgent ?? 'Unknown browser';
  const address = session.ipAddress ?? 'Unknown address';

  return (
    <li className="flex flex-wrap items-start gap-3 py-3.5 sm:flex-nowrap">
      <DeviceIcon session={session} />
      <div className="grid min-w-0 flex-1 gap-1">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <span className="min-w-0 break-words">{device}</span>
          {session.current && (
            <Badge tone="success" dot>
              This device
            </Badge>
          )}
        </p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <dt>IP address</dt>
          <dd className="font-mono break-all text-foreground/80">{address}</dd>
          <dt>Last active</dt>
          <dd>
            {session.current ? (
              'Now'
            ) : (
              <time dateTime={session.lastSeenAt} title={formatDateTime(session.lastSeenAt)}>
                {sentenceStart(formatRelative(session.lastSeenAt))}
              </time>
            )}
          </dd>
          <dt>Signed in</dt>
          <dd>
            <time dateTime={session.createdAt}>{formatDateTime(session.createdAt)}</time>
          </dd>
        </dl>
      </div>
      {!session.current && (
        <ConfirmDialog
          // The opening button is the dialog's trigger, so focus returns to it on close.
          trigger={
            <Button
              variant="secondary"
              size="sm"
              className="ml-12 sm:ml-0"
              aria-label={`Sign out ${device} (${address})`}
              onClick={() => revoke.reset()}
            >
              <LogOut aria-hidden="true" />
              Sign out
            </Button>
          }
          open={confirming}
          onOpenChange={setConfirming}
          title="Sign out this session?"
          description={`${device} at ${address} will be signed out and need to sign in again.`}
          confirmLabel="Sign out session"
          pending={revoke.isPending}
          error={revoke.isError ? accountErrorMessage(revoke.error) : undefined}
          onConfirm={() =>
            revoke.mutate(session.id, {
              onSuccess: () => setConfirming(false),
            })
          }
        />
      )}
    </li>
  );
}

function SessionsSkeleton() {
  return (
    <div role="status" aria-label="Loading sessions" className="grid gap-3 py-2">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="size-9 rounded-lg" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-56" />
          </div>
        </div>
      ))}
    </div>
  );
}

function SessionsCard() {
  const sessions = useAccountSessions();
  const revokeOthers = useRevokeOtherSessions();
  const signInAgain = useSignInAgain();
  const [confirmingAll, setConfirmingAll] = useState(false);
  const [revokedCount, setRevokedCount] = useState<number>();

  // The current session first, then the rest as the server ordered them (most recent first).
  const list = sessions.data
    ? [...sessions.data.data].sort((a, b) => Number(b.current) - Number(a.current))
    : [];
  const others = list.filter((session) => !session.current).length;

  return (
    <Card aria-labelledby="account-sessions-title">
      <CardHeader>
        <div>
          <CardTitle id="account-sessions-title">Active sessions</CardTitle>
          <CardDescription>
            Where you’re signed in. Sign out anything you don’t recognize, then change your
            password.
          </CardDescription>
        </div>
        {sessions.isSuccess && (
          <ConfirmDialog
            // The opening button is the dialog's trigger, so focus returns to it on close.
            trigger={
              <Button
                variant="secondary"
                size="sm"
                disabled={others === 0}
                onClick={() => revokeOthers.reset()}
              >
                <ShieldCheck aria-hidden="true" />
                Sign out other sessions
              </Button>
            }
            open={confirmingAll}
            onOpenChange={setConfirmingAll}
            title="Sign out all other sessions?"
            description="Every other browser and device signed in to your account will be signed out. You’ll stay signed in here."
            confirmLabel="Sign out other sessions"
            pending={revokeOthers.isPending}
            error={revokeOthers.isError ? accountErrorMessage(revokeOthers.error) : undefined}
            onConfirm={() =>
              revokeOthers.mutate(undefined, {
                onSuccess: (result) => {
                  setRevokedCount(result.revokedCount);
                  setConfirmingAll(false);
                },
              })
            }
          />
        )}
      </CardHeader>
      {/* Outside the content grid: an empty live region must stay in the page (so the result
          is announced) without taking a grid row and its gap. */}
      <div role="status" aria-live="polite" className="px-5">
        {revokedCount !== undefined && (
          <Alert tone="success" title="Other sessions signed out" className="mt-4">
            {revokedCount === 0
              ? 'There were no other active sessions.'
              : `Signed out ${revokedCount} other ${revokedCount === 1 ? 'session' : 'sessions'}.`}
          </Alert>
        )}
      </div>
      <CardContent className="grid gap-3">
        {sessions.isPending ? (
          <SessionsSkeleton />
        ) : sessions.isError ? (
          isSessionEnded(sessions.error) ? (
            <ErrorState
              title="Your session has ended"
              description="You were signed out, possibly from another device. Sign in again to manage your sessions."
              retryLabel="Sign in again"
              onRetry={signInAgain}
              className="border-0 py-8"
            />
          ) : (
            <ErrorState
              title="Couldn’t load your sessions"
              description={describeAuthError(sessions.error)}
              onRetry={() => void sessions.refetch()}
              retrying={sessions.isRefetching}
              className="border-0 py-8"
            />
          )
        ) : list.length === 0 ? (
          <EmptyState
            icon={Monitor}
            title="No active sessions"
            description="No active sessions were found for your account."
            className="py-8"
          />
        ) : (
          <>
            <ul aria-label="Active sessions" className="divide-y divide-border">
              {list.map((session) => (
                <SessionRow key={session.id} session={session} />
              ))}
            </ul>
            {others === 0 && (
              <p className="text-sm text-muted-foreground">You aren’t signed in anywhere else.</p>
            )}
            {list.length >= ACCOUNT_SESSION_LIST_LIMIT && (
              <p className="text-xs text-muted-foreground">
                Showing your {ACCOUNT_SESSION_LIST_LIMIT} most recently active sessions. “Sign out
                other sessions” signs out all of them.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function AccountPage() {
  return (
    <>
      <PageHeader
        title="Account"
        description="Your profile, password and the devices signed in to your account."
      />
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="grid items-start gap-5">
          <ProfileCard />
          <PasswordCard />
        </div>
        <SessionsCard />
      </div>
    </>
  );
}
