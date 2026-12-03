import type { AccountSession } from '@pulsedesk/shared';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { bodyOf } from '@/test/fixtures';
import { SIGNED_IN_SESSION, mockApi, problem, renderApp, useDesktopViewport } from '@/test/render';

const CURRENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LAPTOP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PHONE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function accountSession(overrides: Partial<AccountSession> = {}): AccountSession {
  return {
    id: CURRENT_ID,
    current: true,
    createdAt: '2026-11-01T09:00:00.000Z',
    lastSeenAt: '2026-11-09T11:59:00.000Z',
    expiresAt: '2026-11-15T09:00:00.000Z',
    idleExpiresAt: '2026-11-09T23:59:00.000Z',
    userAgent: 'Chrome on Windows',
    ipAddress: '203.0.113.7',
    ...overrides,
  };
}

const LAPTOP = accountSession({
  id: LAPTOP_ID,
  current: false,
  userAgent: 'Safari on macOS',
  ipAddress: '198.51.100.20',
});
const PHONE = accountSession({
  id: PHONE_ID,
  current: false,
  userAgent: null,
  ipAddress: null,
});

const CURRENT_PASSWORD = 'my current password';
const NEW_PASSWORD = 'a brand new passphrase';

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

/** The account page's API, with a live session list that revocations change. */
function mockAccount(
  options: { sessions?: AccountSession[]; routes?: Record<string, Route>; session?: object } = {},
) {
  let sessions = options.sessions ?? [accountSession(), LAPTOP, PHONE];
  const calls: { method: string; path: string; body: unknown }[] = [];
  const record = (method: string, path: string, init: RequestInit | undefined) =>
    calls.push({ method, path, body: bodyOf(init) });
  const fetchMock = mockApi({
    ...(options.session && { session: options.session }),
    routes: {
      'GET /api/v1/account/sessions': (init) => {
        record('GET', '/api/v1/account/sessions', init);
        return Response.json({ data: sessions });
      },
      [`DELETE /api/v1/account/sessions/${LAPTOP_ID}`]: (init) => {
        record('DELETE', `/api/v1/account/sessions/${LAPTOP_ID}`, init);
        sessions = sessions.filter((s) => s.id !== LAPTOP_ID);
        return new Response(null, { status: 204 });
      },
      'POST /api/v1/account/sessions/revoke-others': (init) => {
        record('POST', '/api/v1/account/sessions/revoke-others', init);
        const revokedCount = sessions.filter((s) => !s.current).length;
        sessions = sessions.filter((s) => s.current);
        return Response.json({ revokedCount });
      },
      ...options.routes,
    },
  });
  return {
    fetchMock,
    calls,
    setSessions: (next: AccountSession[]) => (sessions = next),
    requests: (method: string, path: string) =>
      calls.filter((c) => c.method === method && c.path === path),
  };
}

function writes(fetchMock: ReturnType<typeof mockApi>, method: string, path: string) {
  return fetchMock.mock.calls.filter(([input, init]) => input === path && init?.method === method);
}

async function openPage() {
  renderApp('/account');
  return screen.findByRole('heading', { level: 1, name: 'Account' });
}

/* ─── Navigation ────────────────────────────────────────────────────────────── */

describe('account page navigation', () => {
  it('is reached from the account menu and shows in the breadcrumb', async () => {
    useDesktopViewport();
    const user = userEvent.setup();
    mockAccount();
    const { router } = renderApp('/dashboard');
    await user.click(await screen.findByRole('button', { name: /account menu for maya chen/i }));
    await user.click(await screen.findByRole('menuitem', { name: 'Account settings' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Account' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/account');
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(breadcrumb).getByText('Account')).toBeInTheDocument();
  });
});

/* ─── Profile ───────────────────────────────────────────────────────────────── */

describe('profile', () => {
  it('shows the signed-in user’s name and email, and sends nothing while unchanged', async () => {
    const { fetchMock } = mockAccount();
    await openPage();
    const form = screen.getByRole('form', { name: 'Profile' });
    expect(within(form).getByLabelText(/^name/i)).toHaveValue('Maya Chen');
    expect(within(form).getByText('maya@brightwave.test')).toBeInTheDocument();
    const save = within(form).getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    // Whitespace-only edits are not a change either.
    await userEvent.setup().type(within(form).getByLabelText(/^name/i), '  ');
    expect(save).toBeDisabled();
    expect(writes(fetchMock, 'PATCH', '/api/v1/account/profile')).toHaveLength(0);
  });

  it('saves a new name and updates the account menu', async () => {
    useDesktopViewport();
    const user = userEvent.setup();
    const { fetchMock } = mockAccount({
      routes: {
        'PATCH /api/v1/account/profile': (init) => {
          const { name } = bodyOf(init) as { name: string };
          return Response.json({ ...SIGNED_IN_SESSION, user: { ...SIGNED_IN_SESSION.user, name } });
        },
      },
    });
    await openPage();
    const form = screen.getByRole('form', { name: 'Profile' });
    const name = within(form).getByLabelText(/^name/i);
    await user.clear(name);
    await user.type(name, '  Maya Chen-Ortiz ');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));

    expect(await within(form).findByText('Saved')).toBeInTheDocument();
    const patches = writes(fetchMock, 'PATCH', '/api/v1/account/profile');
    expect(patches.map(([, init]) => bodyOf(init))).toEqual([{ name: 'Maya Chen-Ortiz' }]);
    expect(name).toHaveValue('Maya Chen-Ortiz');
    expect(
      screen.getByRole('button', { name: /account menu for maya chen-ortiz/i }),
    ).toBeInTheDocument();
  });

  it('validates the name with the shared contract before sending', async () => {
    const user = userEvent.setup();
    const { fetchMock } = mockAccount();
    await openPage();
    const form = screen.getByRole('form', { name: 'Profile' });
    const name = within(form).getByLabelText(/^name/i);
    await user.clear(name);
    await user.type(name, '   ');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(name).toHaveAccessibleDescription('Enter your name');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(name).toHaveFocus());
    expect(writes(fetchMock, 'PATCH', '/api/v1/account/profile')).toHaveLength(0);
  });

  it('shows a server field error on the field, and other failures as an alert', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    mockAccount({
      routes: {
        'PATCH /api/v1/account/profile': () =>
          ++attempt === 1
            ? problem(400, 'VALIDATION_FAILED', {
                errors: [{ path: 'body.name', message: 'Names can be at most 100 characters' }],
              })
            : problem(429, 'RATE_LIMITED'),
      },
    });
    await openPage();
    const form = screen.getByRole('form', { name: 'Profile' });
    const name = within(form).getByLabelText(/^name/i);
    await user.clear(name);
    await user.type(name, 'Someone Else');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(name).toHaveAccessibleDescription('Names can be at most 100 characters'),
    );
    await user.type(name, '!');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/too many attempts/i);
  });
});

/* ─── Password ──────────────────────────────────────────────────────────────── */

async function fillPassword(
  user: ReturnType<typeof userEvent.setup>,
  values: { current?: string; next?: string; confirm?: string },
) {
  const form = screen.getByRole('form', { name: 'Change password' });
  if (values.current !== undefined) {
    await user.type(within(form).getByLabelText(/^current password/i), values.current);
  }
  if (values.next !== undefined) {
    await user.type(within(form).getByLabelText(/^new password/i), values.next);
  }
  if (values.confirm !== undefined) {
    await user.type(within(form).getByLabelText(/^confirm new password/i), values.confirm);
  }
  return form;
}

describe('password change', () => {
  it('validates every field before sending anything', async () => {
    const user = userEvent.setup();
    const { fetchMock } = mockAccount();
    await openPage();
    const form = screen.getByRole('form', { name: 'Change password' });
    const submit = within(form).getByRole('button', { name: 'Change password' });
    const current = within(form).getByLabelText(/^current password/i);
    const next = within(form).getByLabelText(/^new password/i);
    const confirm = within(form).getByLabelText(/^confirm new password/i);

    await user.click(submit);
    expect(current).toHaveAccessibleDescription('Enter your current password');
    expect(next).toHaveAccessibleDescription('Use at least 12 characters');
    expect(confirm).toHaveAccessibleDescription('Confirm your new password');
    await waitFor(() => expect(current).toHaveFocus());

    await user.type(current, CURRENT_PASSWORD);
    await user.type(next, 'short');
    expect(next).toHaveAccessibleDescription('7 more characters needed.');
    await user.type(confirm, 'different');
    await user.click(submit);
    expect(next).toHaveAccessibleDescription('Use at least 12 characters');
    expect(confirm).toHaveAccessibleDescription('Passwords don’t match');

    await user.clear(next);
    await user.type(next, 'MAYA@brightwave.test');
    await user.clear(confirm);
    await user.type(confirm, 'MAYA@brightwave.test');
    await user.click(submit);
    expect(next).toHaveAccessibleDescription('Your password can’t be your email address');

    await user.clear(next);
    await user.type(next, CURRENT_PASSWORD);
    await user.clear(confirm);
    await user.type(confirm, CURRENT_PASSWORD);
    await user.click(submit);
    expect(next).toHaveAccessibleDescription('Choose a password different from your current one');

    expect(writes(fetchMock, 'POST', '/api/v1/account/password')).toHaveLength(0);
  });

  it('shows and hides each password on request', async () => {
    const user = userEvent.setup();
    mockAccount();
    await openPage();
    const form = await fillPassword(user, { current: CURRENT_PASSWORD });
    const current = within(form).getByLabelText(/^current password/i);
    expect(current).toHaveAttribute('type', 'password');
    const toggles = within(form).getAllByRole('button', { name: 'Show password' });
    expect(toggles).toHaveLength(3);
    await user.click(toggles[0]!);
    expect(current).toHaveAttribute('type', 'text');
    expect(within(form).getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('changes the password, keeps the user signed in and clears every field', async () => {
    const user = userEvent.setup();
    const { fetchMock, requests } = mockAccount({
      routes: {
        'POST /api/v1/account/password': () => Response.json(SIGNED_IN_SESSION),
      },
    });
    const { router } = renderApp('/account');
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    await screen.findByRole('list', { name: 'Active sessions' });
    const listsBefore = requests('GET', '/api/v1/account/sessions').length;

    const form = await fillPassword(user, {
      current: CURRENT_PASSWORD,
      next: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    await user.click(within(form).getByRole('button', { name: 'Change password' }));

    expect(await within(form).findByText('Password changed')).toBeInTheDocument();
    // Only the contract's fields are sent: the confirmation stays in the browser.
    const posts = writes(fetchMock, 'POST', '/api/v1/account/password');
    expect(posts.map(([, init]) => bodyOf(init))).toEqual([
      { currentPassword: CURRENT_PASSWORD, newPassword: NEW_PASSWORD },
    ]);
    for (const label of [/^current password/i, /^new password/i, /^confirm new password/i]) {
      expect(within(form).getByLabelText(label)).toHaveValue('');
    }
    // Still signed in, on the same page; the session list is re-read (the session rotated).
    expect(router.state.location.pathname).toBe('/account');
    await waitFor(() =>
      expect(requests('GET', '/api/v1/account/sessions').length).toBeGreaterThan(listsBefore),
    );
    // No password reached browser storage.
    const storage = (area: Storage) =>
      Array.from({ length: area.length }, (_, i) => area.getItem(area.key(i) ?? '') ?? '').join();
    const stored = storage(localStorage) + storage(sessionStorage);
    expect(stored).not.toContain(CURRENT_PASSWORD);
    expect(stored).not.toContain(NEW_PASSWORD);
  });

  it('shows an incorrect current password on its field and clears only that field', async () => {
    const user = userEvent.setup();
    mockAccount({
      routes: {
        'POST /api/v1/account/password': () =>
          problem(400, 'VALIDATION_FAILED', {
            errors: [{ path: 'body.currentPassword', message: 'Incorrect password' }],
          }),
      },
    });
    const { router } = renderApp('/account');
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    const form = await fillPassword(user, {
      current: 'not my password',
      next: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    await user.click(within(form).getByRole('button', { name: 'Change password' }));

    const current = within(form).getByLabelText(/^current password/i);
    await waitFor(() => expect(current).toHaveAccessibleDescription('Incorrect password'));
    expect(current).toHaveValue('');
    await waitFor(() => expect(current).toHaveFocus());
    expect(within(form).getByLabelText(/^new password/i)).toHaveValue(NEW_PASSWORD);
    // A refused password never signs the user out.
    expect(router.state.location.pathname).toBe('/account');
  });

  it('sends one request however often the button is pressed', async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    const { fetchMock } = mockAccount({
      routes: {
        'POST /api/v1/account/password': () =>
          new Promise<Response>((resolve) => (release = resolve)),
      },
    });
    await openPage();
    const form = await fillPassword(user, {
      current: CURRENT_PASSWORD,
      next: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    const submit = within(form).getByRole('button', { name: 'Change password' });
    await user.click(submit);
    await user.click(submit);
    await user.keyboard('{Enter}');
    expect(writes(fetchMock, 'POST', '/api/v1/account/password')).toHaveLength(1);
    expect(within(form).getByLabelText(/^current password/i)).toBeDisabled();
    act(() => release(Response.json(SIGNED_IN_SESSION)));
    expect(await within(form).findByText('Password changed')).toBeInTheDocument();
  });

  it('explains rate limiting and an ended session without signing out by itself', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    mockAccount({
      routes: {
        'POST /api/v1/account/password': () =>
          ++attempt === 1 ? problem(429, 'RATE_LIMITED') : problem(401, 'UNAUTHENTICATED'),
      },
    });
    await openPage();
    const form = await fillPassword(user, {
      current: CURRENT_PASSWORD,
      next: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    const submit = within(form).getByRole('button', { name: 'Change password' });
    await user.click(submit);
    expect(await within(form).findByRole('alert')).toHaveTextContent(/too many attempts/i);
    await user.click(submit);
    expect(await within(form).findByText('Your session has ended')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
  });
});

/* ─── Sessions ──────────────────────────────────────────────────────────────── */

describe('active sessions', () => {
  it('lists sessions with device, address and times, the current one first and marked', async () => {
    mockAccount({ sessions: [LAPTOP, accountSession(), PHONE] });
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);

    const [first, second, third] = items as [HTMLElement, HTMLElement, HTMLElement];
    expect(first).toHaveTextContent('Chrome on Windows');
    expect(within(first).getByText('This device')).toBeInTheDocument();
    expect(first).toHaveTextContent('203.0.113.7');
    expect(within(first).queryByRole('button', { name: /sign out/i })).not.toBeInTheDocument();

    expect(second).toHaveTextContent('Safari on macOS');
    expect(second).toHaveTextContent('198.51.100.20');
    expect(within(second).queryByText('This device')).not.toBeInTheDocument();
    expect(within(second).getByText('Last active')).toBeInTheDocument();
    expect(within(second).getByText('Signed in')).toBeInTheDocument();
    expect(second.querySelector(`time[datetime="${LAPTOP.lastSeenAt}"]`)).not.toBeNull();

    expect(third).toHaveTextContent('Unknown browser');
    expect(third).toHaveTextContent('Unknown address');
    expect(screen.getAllByText('This device')).toHaveLength(1);
  });

  it('capitalizes "Last active" the same way for the current session and the others', async () => {
    const now = Date.now();
    const justNow = accountSession({
      id: LAPTOP_ID,
      current: false,
      lastSeenAt: new Date(now - 5_000).toISOString(),
    });
    const yesterday = accountSession({
      id: PHONE_ID,
      current: false,
      lastSeenAt: new Date(now - 26 * 60 * 60_000).toISOString(),
    });
    mockAccount({ sessions: [accountSession(), justNow, yesterday] });
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    const [current, recent, older] = within(list).getAllByRole('listitem') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    const lastActive = (item: HTMLElement) =>
      within(item).getByText('Last active').nextElementSibling?.textContent ?? '';

    expect(lastActive(current)).toBe('Now');
    // The shared relative formatter says "now" / "yesterday"; in this column it starts upper-case.
    expect(lastActive(recent)).toBe('Now');
    expect(lastActive(older)).toMatch(/^[A-Z0-9]/);
    expect(lastActive(older)).toMatch(/yesterday|day/i);
  });

  it('signs out one session after confirmation and refreshes the list', async () => {
    const user = userEvent.setup();
    const { requests } = mockAccount();
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    await user.click(
      within(list).getByRole('button', { name: 'Sign out Safari on macOS (198.51.100.20)' }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Sign out this session?' });
    expect(dialog).toHaveTextContent('Safari on macOS at 198.51.100.20');
    // Nothing happens before confirming.
    expect(requests('DELETE', `/api/v1/account/sessions/${LAPTOP_ID}`)).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Sign out session' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(requests('DELETE', `/api/v1/account/sessions/${LAPTOP_ID}`)).toHaveLength(1);
    await waitFor(() =>
      expect(within(list).queryByText('Safari on macOS')).not.toBeInTheDocument(),
    );
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  });

  it('cancelling the confirmation signs nothing out', async () => {
    const user = userEvent.setup();
    const { requests } = mockAccount();
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    await user.click(within(list).getAllByRole('button', { name: /^sign out /i })[0]!);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(requests('DELETE', `/api/v1/account/sessions/${LAPTOP_ID}`)).toHaveLength(0);
  });

  it('treats a session that already disappeared as signed out and refreshes', async () => {
    const user = userEvent.setup();
    const { setSessions } = mockAccount({
      routes: {
        [`DELETE /api/v1/account/sessions/${LAPTOP_ID}`]: () => problem(404, 'NOT_FOUND'),
      },
    });
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    // It expired on the server while the page was open.
    setSessions([accountSession(), PHONE]);
    await user.click(
      within(list).getByRole('button', { name: 'Sign out Safari on macOS (198.51.100.20)' }),
    );
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Sign out session' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(within(list).queryByText('Safari on macOS')).not.toBeInTheDocument(),
    );
  });

  it('keeps the dialog open with the reason when signing out fails', async () => {
    const user = userEvent.setup();
    mockAccount({
      routes: {
        [`DELETE /api/v1/account/sessions/${LAPTOP_ID}`]: () => problem(429, 'RATE_LIMITED'),
      },
    });
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    await user.click(
      within(list).getByRole('button', { name: 'Sign out Safari on macOS (198.51.100.20)' }),
    );
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Sign out session' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/too many attempts/i);
  });

  it('signs out every other session after confirmation and reports how many', async () => {
    const user = userEvent.setup();
    const { requests } = mockAccount();
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    await user.click(screen.getByRole('button', { name: 'Sign out other sessions' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Sign out all other sessions?',
    });
    expect(dialog).toHaveTextContent(/stay signed in here/i);
    await user.click(within(dialog).getByRole('button', { name: 'Sign out other sessions' }));

    expect(await screen.findByText('Signed out 2 other sessions.')).toBeInTheDocument();
    expect(requests('POST', '/api/v1/account/sessions/revoke-others')).toHaveLength(1);
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
    expect(within(list).getByText('This device')).toBeInTheDocument();
    expect(screen.getByText('You aren’t signed in anywhere else.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out other sessions' })).toBeDisabled();
  });

  it('disables "sign out other sessions" when this is the only session', async () => {
    mockAccount({ sessions: [accountSession()] });
    await openPage();
    await screen.findByRole('list', { name: 'Active sessions' });
    expect(screen.getByRole('button', { name: 'Sign out other sessions' })).toBeDisabled();
    expect(screen.getByText('You aren’t signed in anywhere else.')).toBeInTheDocument();
  });

  it('shows a loading state while the list loads', async () => {
    mockAccount({
      routes: { 'GET /api/v1/account/sessions': () => new Promise<Response>(() => undefined) },
    });
    await openPage();
    expect(screen.getByRole('status', { name: 'Loading sessions' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Sign out other sessions' }),
    ).not.toBeInTheDocument();
  });

  it('shows an empty state if the server lists no sessions', async () => {
    mockAccount({ sessions: [] });
    await openPage();
    expect(await screen.findByText('No active sessions')).toBeInTheDocument();
  });

  it('shows an error with a working retry', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    mockAccount({
      routes: {
        'GET /api/v1/account/sessions': () =>
          ++attempt === 1
            ? problem(500, 'INTERNAL_ERROR')
            : Response.json({ data: [accountSession()] }),
      },
    });
    await openPage();
    expect(await screen.findByText('Couldn’t load your sessions')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Active sessions' })).toBeInTheDocument();
  });

  it('handles a session that ended elsewhere: explains, then goes to sign-in', async () => {
    const user = userEvent.setup();
    let signedOut = false;
    mockAccount({
      routes: {
        'GET /api/v1/account/sessions': () => problem(401, 'UNAUTHENTICATED'),
        'GET /api/v1/auth/session': () =>
          signedOut ? problem(401, 'UNAUTHENTICATED') : Response.json(SIGNED_IN_SESSION),
      },
    });
    const { router } = renderApp('/account');
    expect(await screen.findByText('Your session has ended')).toBeInTheDocument();
    signedOut = true;
    await user.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
  });
});

describe('session sign-out dialogs return focus', () => {
  it('to the session’s Sign out button after Cancel', async () => {
    const user = userEvent.setup();
    mockAccount();
    await openPage();
    const list = await screen.findByRole('list', { name: 'Active sessions' });
    const button = within(list).getByRole('button', {
      name: 'Sign out Safari on macOS (198.51.100.20)',
    });
    await user.click(button);
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('to “Sign out other sessions” after Escape', async () => {
    const user = userEvent.setup();
    mockAccount();
    await openPage();
    await screen.findByRole('list', { name: 'Active sessions' });
    const button = screen.getByRole('button', { name: 'Sign out other sessions' });
    await user.click(button);
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });
});

/* ─── Without an active organization (left, removed or deleted) ─────────────── */

/** Signed in, but a member of no organization at all. */
const NO_ORGANIZATIONS = { ...SIGNED_IN_SESSION, activeOrganization: null, organizations: [] };
/** Signed in, no active organization, but another one to choose. */
const ANOTHER_ORGANIZATION = {
  ...SIGNED_IN_SESSION,
  activeOrganization: null,
  organizations: SIGNED_IN_SESSION.organizations.slice(1),
};

/** Requests to anything other than the session, health and account endpoints. */
function tenantRequests(fetchMock: ReturnType<typeof mockApi>) {
  return fetchMock.mock.calls
    .map(([input]) =>
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    .filter(
      (path) =>
        path !== '/health' &&
        path !== '/api/v1/auth/session' &&
        !path.startsWith('/api/v1/account/'),
    );
}

describe('account page without an active organization', () => {
  it('shows profile, password and sessions in a minimal frame, without the app shell', async () => {
    const { fetchMock } = mockAccount({ session: NO_ORGANIZATIONS });
    await openPage();
    expect(screen.getByRole('form', { name: 'Profile' })).toBeInTheDocument();
    expect(screen.getByRole('form', { name: /password/i })).toBeInTheDocument();
    expect(await screen.findByText('Safari on macOS')).toBeInTheDocument();
    // No organization navigation: no sidebar links, no organization switcher.
    expect(screen.queryByRole('link', { name: 'Dashboard' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Tickets' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(tenantRequests(fetchMock)).toEqual([]);
  });

  it('saves a new name there', async () => {
    const user = userEvent.setup();
    const { fetchMock } = mockAccount({
      session: NO_ORGANIZATIONS,
      routes: {
        'PATCH /api/v1/account/profile': (init) => {
          const { name } = bodyOf(init) as { name: string };
          return Response.json({ ...NO_ORGANIZATIONS, user: { ...NO_ORGANIZATIONS.user, name } });
        },
      },
    });
    await openPage();
    const form = screen.getByRole('form', { name: 'Profile' });
    const name = within(form).getByLabelText(/^name/i);
    await user.clear(name);
    await user.type(name, 'Maya Ortiz');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(await within(form).findByText('Saved')).toBeInTheDocument();
    expect(
      writes(fetchMock, 'PATCH', '/api/v1/account/profile').map(([, init]) => bodyOf(init)),
    ).toEqual([{ name: 'Maya Ortiz' }]);
  });

  it('accepts a trailing slash on the account path', async () => {
    mockAccount({ session: NO_ORGANIZATIONS });
    renderApp('/account/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Account' })).toBeInTheDocument();
  });

  it('offers to go back to choosing an organization when another one remains', async () => {
    mockAccount({ session: ANOTHER_ORGANIZATION });
    await openPage();
    expect(screen.getByRole('link', { name: 'Choose an organization' })).toHaveAttribute(
      'href',
      '/',
    );
  });

  it.each(['/dashboard', '/settings', '/audit-log', '/tickets', '/accounts', '/account/x'])(
    'keeps every other path (%s) behind the organization chooser, calling no tenant API',
    async (path) => {
      const { fetchMock } = mockAccount({ session: NO_ORGANIZATIONS });
      renderApp(path);
      expect(await screen.findByText('No organization access')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
      expect(tenantRequests(fetchMock)).toEqual([]);
    },
  );

  it('explains how to join an organization and links to account settings', async () => {
    const user = userEvent.setup();
    mockAccount({ session: NO_ORGANIZATIONS });
    const { router } = renderApp('/dashboard');
    expect(await screen.findByText('No organization access')).toBeInTheDocument();
    expect(
      screen.getByText(/accept an invitation from its owner or an admin/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/you can still manage your account/i)).toBeInTheDocument();
    expect(screen.queryByText(/invite you again/i)).toBeNull();
    // "Account settings" and "Sign out" are aligned alike (both centred account actions).
    const alignment = (el: HTMLElement) =>
      [...el.classList].filter((c) => /^(justify|text|items)-/.test(c)).sort();
    expect(alignment(screen.getByRole('link', { name: 'Account settings' }))).toEqual(
      alignment(screen.getByRole('button', { name: 'Sign out' })),
    );
    expect(screen.getByRole('link', { name: 'Account settings' })).not.toHaveClass('justify-start');

    await user.click(screen.getByRole('link', { name: 'Account settings' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Account' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/account');
  });

  it('still opens the account page inside the app shell when an organization is active', async () => {
    useDesktopViewport();
    mockAccount();
    await openPage();
    expect(screen.getByRole('link', { name: 'Dashboard' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Back' })).toBeNull();
  });
});
