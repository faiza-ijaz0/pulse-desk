import { ArrowLeft, Building2, CircleUser, LogOut } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, Navigate, Outlet, useLocation } from 'react-router';
import { StartupLoader } from '@/components/common/startup-loader';
import { ErrorState } from '@/components/common/states';
import { BrandMark } from '@/components/layout/brand';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert } from '@/components/ui/misc';
import { Spinner } from '@/components/ui/spinner';
import { ApiUnavailableError } from '@/lib/api-client';
import { isTransientApiError } from '@/lib/retry';
import { describeAuthError } from './form-helpers';
import {
  SessionProvider,
  SignedInUserProvider,
  useLogout,
  useSessionQuery,
  useSwitchOrganization,
  type ActiveSession,
} from './session';

/** The account page: the one signed-in page that needs no organization (the API agrees). */
export const ACCOUNT_PATH = '/account';

/** Whether `pathname` is the account page (a trailing slash is the same page). */
export function isAccountPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === ACCOUNT_PATH;
}

function FullScreen({ children }: { children: ReactNode }) {
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center px-4 py-10">
      {children}
    </main>
  );
}

type SignedInSession = NonNullable<ReturnType<typeof useSessionQuery>['data']>;

/**
 * Shown when the user is signed in without an active organization: they left it, were
 * removed, or it was deleted. They pick one of their remaining organizations, open their
 * account settings (which need no organization), or sign out.
 */
function ChooseOrganization({ session }: { session: SignedInSession }) {
  const switchOrganization = useSwitchOrganization();
  const logout = useLogout();

  return (
    <FullScreen>
      <Card className="w-full max-w-md">
        <CardHeader className="flex-col items-start">
          <BrandMark className="mb-2" />
          <CardTitle>
            {session.organizations.length > 0 ? 'Choose an organization' : 'No organization access'}
          </CardTitle>
          <CardDescription>
            {session.organizations.length > 0
              ? 'You no longer have access to the organization you were using. Continue in another one.'
              : `You’re signed in as ${session.user.email}, but you aren’t a member of any organization. To join one, accept an invitation from its owner or an admin. You can still manage your account.`}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2">
          {switchOrganization.isError && (
            <Alert tone="danger" title="Couldn’t switch organization">
              {describeAuthError(switchOrganization.error)}
            </Alert>
          )}
          {session.organizations.map((organization) => (
            <Button
              key={organization.id}
              variant="secondary"
              className="justify-start"
              loading={
                switchOrganization.isPending && switchOrganization.variables === organization.id
              }
              disabled={switchOrganization.isPending}
              onClick={() => switchOrganization.mutate(organization.id)}
            >
              <Building2 aria-hidden="true" />
              {organization.name}
            </Button>
          ))}
          {/* Centred like "Sign out" below: both are account actions, not organizations. */}
          <Button asChild variant="ghost">
            <Link to={ACCOUNT_PATH}>
              <CircleUser aria-hidden="true" />
              Account settings
            </Link>
          </Button>
          <Button variant="ghost" onClick={() => logout.mutate()} loading={logout.isPending}>
            <LogOut aria-hidden="true" />
            Sign out
          </Button>
        </CardContent>
      </Card>
    </FullScreen>
  );
}

/**
 * The account page without an active organization: a minimal frame instead of the app shell,
 * whose sidebar, search and organization switcher all belong to an organization. Only the
 * signed-in user is provided, so organization pages can't render here; RequireAuth lets only
 * the account path through, and the account API needs a session but no organization.
 */
function AccountWithoutOrganization({ session }: { session: SignedInSession }) {
  const logout = useLogout();
  return (
    <SignedInUserProvider user={session.user}>
      <div className="min-h-dvh">
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3 md:px-6">
          <div className="flex items-center gap-3">
            <BrandMark />
            <Button asChild variant="ghost" size="sm">
              <Link to="/">
                <ArrowLeft aria-hidden="true" />
                {session.organizations.length > 0 ? 'Choose an organization' : 'Back'}
              </Link>
            </Button>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => logout.mutate()}
            loading={logout.isPending}
          >
            <LogOut aria-hidden="true" />
            Sign out
          </Button>
        </header>
        <main
          id="main"
          tabIndex={-1}
          className="mx-auto w-full max-w-[1400px] px-4 py-6 focus:outline-none md:px-6 lg:px-8 lg:py-8"
        >
          <Outlet />
        </main>
      </div>
    </SignedInUserProvider>
  );
}

/**
 * Layout guard for the signed-in app. The session comes from `GET /api/v1/auth/session`
 * (the browser sends the HttpOnly cookie); nothing about it is kept in browser storage.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const session = useSessionQuery();
  const location = useLocation();

  if (session.isPending) {
    // TanStack pauses queries while the browser reports no network, and resumes on reconnect.
    const offline = session.fetchStatus === 'paused';
    // Only after a transient failure such as a cold start.
    const reconnecting = session.failureCount > 0;
    // The usual case: the first answer is on its way. Nothing protected renders until it
    // lands, and only a wait that needs explaining gets more than the quiet loader.
    if (!offline && !reconnecting) return <StartupLoader />;
    return (
      <FullScreen>
        <div
          role="status"
          className="flex max-w-sm flex-col items-center gap-4 text-center text-sm text-muted-foreground"
        >
          <BrandMark className="size-9" />
          <span className="flex items-center gap-2 font-medium text-foreground">
            {!offline && <Spinner />}
            {offline ? 'You’re offline' : 'Connecting to PulseDesk…'}
          </span>
          <span>
            {offline
              ? 'PulseDesk will reconnect automatically when your connection is back.'
              : 'The server may be starting up after a period of inactivity. This can take up to a minute.'}
          </span>
        </div>
      </FullScreen>
    );
  }

  if (session.isError) {
    // Automatic retries are used up: say so and let the user try again, rather than
    // claiming that no API exists.
    if (isTransientApiError(session.error)) {
      return (
        <FullScreen>
          <ErrorState
            className="w-full max-w-md"
            title="PulseDesk isn’t responding"
            description="We tried for a while but couldn’t reach the server. Check your connection, then try again."
            onRetry={() => void session.refetch()}
            retrying={session.isFetching}
          />
        </FullScreen>
      );
    }
    // No API is attached at all (a frontend-only deployment): the sign-in page explains it.
    if (session.error instanceof ApiUnavailableError) {
      return <Navigate to="/login" replace state={{ from: location.pathname }} />;
    }
    return (
      <FullScreen>
        <ErrorState
          className="w-full max-w-md"
          title="We couldn’t load your session"
          description={describeAuthError(session.error)}
          onRetry={() => void session.refetch()}
          retrying={session.isFetching}
        />
      </FullScreen>
    );
  }

  if (session.data === null) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  const { activeOrganization } = session.data;
  if (activeOrganization === null) {
    // The account page needs no organization; everything else does.
    if (isAccountPath(location.pathname)) {
      return <AccountWithoutOrganization session={session.data} />;
    }
    return <ChooseOrganization session={session.data} />;
  }

  const active: ActiveSession = { ...session.data, activeOrganization };
  return <SessionProvider session={active}>{children}</SessionProvider>;
}
