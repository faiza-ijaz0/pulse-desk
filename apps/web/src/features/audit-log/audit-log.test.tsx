import type { AuditEntry, AuditLogResponse } from '@pulsedesk/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AGENT_ID, MEMBERS, ME, json, sessionAs } from '@/test/fixtures';
import { SIGNED_IN_SESSION, mockApi, problem, renderApp, useDesktopViewport } from '@/test/render';

const MAYA = { userId: ME, currentName: 'Maya Chen', currentEmail: 'maya@brightwave.test' };

function entry(overrides: Partial<AuditEntry> & Pick<AuditEntry, 'details'>): AuditEntry {
  return {
    id: crypto.randomUUID(),
    action: overrides.details.type,
    category: 'members',
    createdAt: '2026-11-01T10:00:00.000Z',
    actor: MAYA,
    target: { type: 'Membership', id: AGENT_ID, label: 'Jonah Reyes' },
    requestId: 'req-123',
    ...overrides,
  };
}

const ROLE_CHANGE = entry({
  details: { type: 'membership.role_changed', from: 'AGENT', to: 'ADMIN' },
});
const TEAM_CREATED = entry({
  category: 'teams',
  target: { type: 'Team', id: crypto.randomUUID(), label: 'Billing' },
  details: { type: 'team.created', name: 'Billing' },
});
const REFUSED = entry({
  category: 'invitations',
  actor: null,
  target: { type: 'Invitation', id: crypto.randomUUID(), label: 'invitee@example.com' },
  details: { type: 'invitation.accept_refused', reason: 'email_mismatch' },
});

type AuditHandler = (url: URL) => Response | Promise<Response>;

/** The app's API, with `/api/v1/audit-log?…` answered by `handler` (query strings vary). */
function mockAudit(handler: AuditHandler, session: object = SIGNED_IN_SESSION) {
  const fetchMock = mockApi({ session, routes: { 'GET /api/v1/members': json(MEMBERS) } });
  const base = fetchMock.getMockImplementation();
  const auditCalls: URL[] = [];
  fetchMock.mockImplementation((input, init) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (path.startsWith('/api/v1/audit-log')) {
      const url = new URL(path, 'http://localhost');
      auditCalls.push(url);
      return Promise.resolve(handler(url));
    }
    return base ? base(input, init) : Promise.reject(new Error('no base mock'));
  });
  return { fetchMock, auditCalls };
}

const page = (data: AuditEntry[], nextCursor: string | null = null): Response =>
  Response.json({ data, nextCursor } satisfies AuditLogResponse);

async function openAuditLog(path = '/audit-log') {
  const utils = renderApp(path);
  await screen.findByRole('heading', { level: 1, name: 'Audit log' });
  return utils;
}

/* ─── Navigation by role ────────────────────────────────────────────────────── */

describe('audit log navigation', () => {
  it.each(['OWNER', 'ADMIN'] as const)('is in the Configure section for a %s', async (role) => {
    useDesktopViewport();
    mockAudit(() => page([]), sessionAs(role));
    renderApp('/dashboard');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: /audit log/i })).toHaveAttribute(
      'href',
      '/audit-log',
    );
  });

  it('is hidden from agents in the sidebar, the mobile drawer and the command palette', async () => {
    const user = userEvent.setup();
    mockAudit(() => page([]), sessionAs('AGENT'));
    renderApp('/dashboard');
    await screen.findByRole('heading', { name: 'Support overview' });
    // Small screen: the drawer.
    await user.click(screen.getByRole('button', { name: 'Open navigation' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('link', { name: /settings/i })).toBeInTheDocument();
    expect(within(drawer).queryByRole('link', { name: /audit log/i })).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The command palette.
    await user.keyboard('{Control>}k{/Control}');
    const input = await screen.findByRole('combobox', { name: 'Search commands' });
    await user.type(input, 'audit');
    expect(screen.queryByRole('option', { name: /audit log/i })).toBeNull();
  });

  it('is in the command palette for an owner', async () => {
    const user = userEvent.setup();
    mockAudit(() => page([]));
    renderApp('/dashboard');
    await screen.findByRole('heading', { name: 'Support overview' });
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox', { name: 'Search commands' }), 'audit');
    expect(await screen.findByRole('option', { name: /audit log/i })).toBeInTheDocument();
  });

  it('tells an agent who opens the address directly, without asking the API', async () => {
    const { auditCalls } = mockAudit(() => page([ROLE_CHANGE]), sessionAs('AGENT'));
    await openAuditLog();
    expect(screen.getByText('You can’t view the audit log')).toBeInTheDocument();
    expect(auditCalls).toEqual([]);
  });
});

/* ─── Table ─────────────────────────────────────────────────────────────────── */

describe('audit log table', () => {
  it('shows when, who (by current name), what and target', async () => {
    useDesktopViewport();
    mockAudit(() => page([ROLE_CHANGE, TEAM_CREATED]));
    await openAuditLog();
    const table = await screen.findByRole('table', { name: 'Audit log' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['When', 'Who', 'What', 'Target', 'Details']);
    const [, first] = within(table).getAllByRole('row');
    expect(first).toHaveTextContent('Changed Jonah Reyes’s role from Agent to Admin');
    expect(first).toHaveTextContent('Maya Chen (current name)');
    expect(first?.querySelector('time')).toHaveAttribute('datetime', ROLE_CHANGE.createdAt);
    expect(screen.getByText(/shown by their current names/i)).toBeInTheDocument();
  });

  it('expands typed details with the request ID', async () => {
    const user = userEvent.setup();
    mockAudit(() => page([ROLE_CHANGE]));
    await openAuditLog();
    const toggle = await screen.findByRole('button', { name: 'Show details: Role changed' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Hide details: Role changed' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const details = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(details).toHaveTextContent('Agent → Admin');
    expect(details).toHaveTextContent('req-123');
  });

  it('never shows who attempted a refused invitation acceptance', async () => {
    const user = userEvent.setup();
    mockAudit(() => page([REFUSED]));
    await openAuditLog();
    expect(
      await screen.findByText(
        'An account with a different email attempted to accept this invitation.',
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Someone outside the organization').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: /show details/i }));
    expect(document.body).toHaveTextContent(/isn’t a member of this organization/);
  });

  it('refuses a response carrying anything outside the contract (such as an IP address)', async () => {
    mockAudit(() =>
      Response.json({ data: [{ ...ROLE_CHANGE, ipAddress: '203.0.113.7' }], nextCursor: null }),
    );
    await openAuditLog();
    expect(await screen.findByText('Couldn’t load the audit log')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('203.0.113.7');
  });
});

/* ─── Filters and the URL ───────────────────────────────────────────────────── */

describe('audit log filters', () => {
  it('keeps filters in the URL and sends them, with local days as instants', async () => {
    const user = userEvent.setup();
    const { auditCalls } = mockAudit(() => page([TEAM_CREATED]));
    const { router } = await openAuditLog();
    const form = screen.getByRole('form', { name: 'Filter the audit log' });

    await user.selectOptions(within(form).getByLabelText('Category'), 'teams');
    await waitFor(() => expect(router.state.location.search).toBe('?category=teams'));
    await user.selectOptions(within(form).getByLabelText('Action'), 'team.created');
    await user.selectOptions(within(form).getByLabelText('Who'), AGENT_ID);
    await user.type(within(form).getByLabelText('From'), '2026-11-01');
    await user.type(within(form).getByLabelText('To'), '2026-11-03');

    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search)).toEqual(
        new URLSearchParams({
          category: 'teams',
          action: 'team.created',
          actor: AGENT_ID,
          from: '2026-11-01',
          to: '2026-11-03',
        }),
      ),
    );
    const last = auditCalls.at(-1);
    expect(last?.searchParams.get('category')).toBe('teams');
    expect(last?.searchParams.get('action')).toBe('team.created');
    expect(last?.searchParams.get('actorUserId')).toBe(AGENT_ID);
    // The start of the first local day, and the start of the day after the last (exclusive).
    expect(last?.searchParams.get('from')).toBe(new Date(2026, 10, 1).toISOString());
    expect(last?.searchParams.get('to')).toBe(new Date(2026, 10, 4).toISOString());
  });

  it('restores filters from the URL, and offers only that category’s actions', async () => {
    const { auditCalls } = mockAudit(() => page([]));
    await openAuditLog('/audit-log?category=tags&action=tag.deleted');
    const form = screen.getByRole('form', { name: 'Filter the audit log' });
    expect(within(form).getByLabelText('Category')).toHaveValue('tags');
    expect(within(form).getByLabelText('Action')).toHaveValue('tag.deleted');
    const actions = within(within(form).getByLabelText('Action')).getAllByRole('option');
    expect(actions.map((o) => o.getAttribute('value'))).toEqual([
      '',
      'tag.created',
      'tag.updated',
      'tag.deleted',
    ]);
    await waitFor(() => expect(auditCalls.at(-1)?.searchParams.get('action')).toBe('tag.deleted'));
  });

  it('drops tampered or mismatched URL values instead of sending them', async () => {
    const { auditCalls } = mockAudit(() => page([]));
    await openAuditLog(
      '/audit-log?category=tags&action=team.created&actor=me&from=2026-02-30&organizationId=x',
    );
    await waitFor(() => expect(auditCalls.length).toBeGreaterThan(0));
    expect([...(auditCalls.at(-1)?.searchParams.keys() ?? [])]).toEqual(['category']);
  });

  it('refuses a range that ends before it starts, without asking the API', async () => {
    const { auditCalls } = mockAudit(() => page([]));
    await openAuditLog('/audit-log?from=2026-11-05&to=2026-11-01');
    expect(screen.getByLabelText('To')).toHaveAccessibleDescription(
      'The end date must be on or after the start date',
    );
    expect(screen.getByText('Check the dates')).toBeInTheDocument();
    expect(auditCalls).toEqual([]);
  });

  it('clears every filter from the empty state', async () => {
    const user = userEvent.setup();
    mockAudit(() => page([]));
    const { router } = await openAuditLog('/audit-log?category=tags');
    expect(await screen.findByText('No entries match these filters')).toBeInTheDocument();
    const empty = screen.getByText('No entries match these filters').closest('div') as HTMLElement;
    await user.click(
      within(empty.parentElement ?? empty).getByRole('button', { name: 'Clear filters' }),
    );
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(await screen.findByText('No activity yet')).toBeInTheDocument();
  });
});

/* ─── Paging and states ─────────────────────────────────────────────────────── */

describe('audit log paging and states', () => {
  it('loads more with the server’s cursor and appends the rows', async () => {
    const user = userEvent.setup();
    const { auditCalls } = mockAudit((url) =>
      url.searchParams.get('cursor') === 'next-page'
        ? page([TEAM_CREATED])
        : page([ROLE_CHANGE], 'next-page'),
    );
    await openAuditLog();
    const table = await screen.findByRole('table', { name: 'Audit log' });
    // The header and one entry; a closed details row is hidden from assistive tech too.
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Created the team “Billing”')).toBeInTheDocument();
    expect(auditCalls.at(-1)?.searchParams.get('cursor')).toBe('next-page');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getByText('That’s everything.')).toBeInTheDocument();
  });

  it('shows a loading state, then an empty one', async () => {
    let release: (response: Response) => void = () => undefined;
    mockAudit(() => new Promise<Response>((resolve) => (release = resolve)));
    await openAuditLog();
    expect(screen.getByRole('status', { name: 'Loading the audit log' })).toBeInTheDocument();
    release(page([]));
    expect(await screen.findByText('No activity yet')).toBeInTheDocument();
  });

  it('shows an error with a working retry', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    mockAudit(() => (++attempt === 1 ? problem(500, 'INTERNAL_ERROR') : page([ROLE_CHANGE])));
    await openAuditLog();
    expect(await screen.findByText('Couldn’t load the audit log')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table', { name: 'Audit log' })).toBeInTheDocument();
  });

  it('explains a 403 (role changed meanwhile) and an ended session', async () => {
    mockAudit(() => problem(403, 'FORBIDDEN'));
    await openAuditLog();
    expect(await screen.findByText('You can’t view the audit log')).toBeInTheDocument();
  });

  it('offers to sign in again when the session has ended', async () => {
    const user = userEvent.setup();
    let signedOut = false;
    const { fetchMock } = mockAudit(() => problem(401, 'UNAUTHENTICATED'));
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input, init) =>
      input === '/api/v1/auth/session' && signedOut
        ? Promise.resolve(problem(401, 'UNAUTHENTICATED'))
        : base
          ? base(input, init)
          : Promise.reject(new Error('no base mock')),
    );
    const { router } = await openAuditLog();
    expect(await screen.findByText('Your session has ended')).toBeInTheDocument();
    signedOut = true;
    await user.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
  });
});
