import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AGENT_ID, MEMBERS, ME, bodyOf, json, sessionAs } from '@/test/fixtures';
import { SIGNED_IN_SESSION, mockApi, problem, renderApp } from '@/test/render';

const ORGANIZATION = {
  id: SIGNED_IN_SESSION.activeOrganization.id,
  name: 'Brightwave Energy',
  slug: 'brightwave',
  createdAt: '2026-10-01T00:00:00.000Z',
  autoCloseEnabled: false,
  autoCloseAfterMinutes: 5760,
};
const PASSWORD = 'my current password';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const CO_OWNER_ID = '55555555-5555-4555-8555-555555555555';
const MANY_MEMBERS = {
  data: [
    ...MEMBERS.data,
    {
      userId: ADMIN_ID,
      name: 'Priya Nair',
      email: 'priya@brightwave.test',
      role: 'ADMIN',
      joinedAt: '2026-10-03T00:00:00.000Z',
    },
    {
      userId: CO_OWNER_ID,
      name: 'Sam Okafor',
      email: 'sam@brightwave.test',
      role: 'OWNER',
      joinedAt: '2026-10-04T00:00:00.000Z',
    },
  ],
};

/** The exact warning Leave and Delete share when it's the user's only organization. */
const ONLY_ORGANIZATION_WARNING = (action: 'leaving' | 'deleting') =>
  `After ${action} it you won’t have an active organization. You can still sign in and open Account settings, but you’ll need an invitation to work in an organization again.`;

/** The session once the active organization is gone (left or deleted): another one remains. */
const WITHOUT_ACTIVE = {
  ...SIGNED_IN_SESSION,
  activeOrganization: null,
  organizations: SIGNED_IN_SESSION.organizations.slice(1),
};

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

function setup(
  options: { session?: object; routes?: Record<string, Route>; members?: object } = {},
) {
  let session: object = options.session ?? SIGNED_IN_SESSION;
  const fetchMock = mockApi({
    routes: {
      'GET /api/v1/organization': json(ORGANIZATION),
      'GET /api/v1/tags': json({ data: [] }),
      'GET /api/v1/members': json(options.members ?? MANY_MEMBERS),
      'GET /api/v1/auth/session': () => Response.json(session),
      ...options.routes,
    },
  });
  return {
    fetchMock,
    setSession: (next: object) => (session = next),
    writes: (method: string, path: string) =>
      fetchMock.mock.calls.filter(([input, init]) => input === path && init?.method === method),
  };
}

async function openSettings() {
  const utils = renderApp('/settings');
  const card = await screen.findByRole('region', { name: 'Danger zone' });
  return { ...utils, card };
}

describe('danger zone: who sees what', () => {
  it('offers owners leave, transfer and delete', async () => {
    setup();
    const { card } = await openSettings();
    for (const name of ['Leave organization', 'Transfer ownership', 'Delete organization']) {
      expect(within(card).getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it.each(['ADMIN', 'AGENT'] as const)('offers a %s only leaving', async (role) => {
    setup({ session: sessionAs(role) });
    const { card } = await openSettings();
    expect(within(card).getByRole('button', { name: 'Leave organization' })).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Transfer ownership' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Delete organization' })).toBeNull();
  });
});

describe('leave organization', () => {
  it('confirms, leaves, and shows the organization chooser without the old organization', async () => {
    const user = userEvent.setup();
    const { setSession, writes } = setup({
      session: sessionAs('AGENT'),
      routes: { 'POST /api/v1/organization/leave': () => new Response(null, { status: 204 }) },
    });
    const { card, router } = await openSettings();
    await user.click(within(card).getByRole('button', { name: 'Leave organization' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Brightwave Energy?' });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(writes('POST', '/api/v1/organization/leave')).toHaveLength(0);

    setSession(WITHOUT_ACTIVE);
    await user.click(within(dialog).getByRole('button', { name: 'Leave organization' }));

    expect(await screen.findByText('Choose an organization')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kestrel Outfitters/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Brightwave Energy/ })).toBeNull();
    expect(writes('POST', '/api/v1/organization/leave')).toHaveLength(1);
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'));
  });

  it('warns when it is the only organization, then still leaves exactly as before', async () => {
    const user = userEvent.setup();
    const only = sessionAs('AGENT');
    const { setSession, writes } = setup({
      session: { ...only, organizations: only.organizations.slice(0, 1) },
      routes: { 'POST /api/v1/organization/leave': () => new Response(null, { status: 204 }) },
    });
    const { card } = await openSettings();
    await user.click(within(card).getByRole('button', { name: 'Leave organization' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Brightwave Energy?' });
    expect(within(dialog).getByText('This is your only organization')).toBeInTheDocument();
    expect(dialog).toHaveTextContent(ONLY_ORGANIZATION_WARNING('leaving'));
    // The warning is a notice, not a gate: focus and the confirm button work as before.
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    setSession({ ...only, activeOrganization: null, organizations: [] });
    await user.click(within(dialog).getByRole('button', { name: 'Leave organization' }));
    expect(await screen.findByText('No organization access')).toBeInTheDocument();
    expect(writes('POST', '/api/v1/organization/leave')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Account settings' })).toBeInTheDocument();
  });

  it('shows no such warning when the user belongs to another organization', async () => {
    const user = userEvent.setup();
    setup({ session: sessionAs('AGENT') });
    const { card } = await openSettings();
    await user.click(within(card).getByRole('button', { name: 'Leave organization' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Brightwave Energy?' });
    expect(within(dialog).queryByText('This is your only organization')).toBeNull();
  });

  it('explains a refusal inside the dialog and keeps the user in the organization', async () => {
    const user = userEvent.setup();
    setup({
      routes: {
        'POST /api/v1/organization/leave': () =>
          problem(409, 'LAST_OWNER', {
            detail: 'You’re the only owner. Transfer ownership to another member before you leave.',
          }),
      },
    });
    const { card } = await openSettings();
    await user.click(within(card).getByRole('button', { name: 'Leave organization' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Leave organization' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/transfer ownership/i);
    expect(
      screen.getByRole('heading', { level: 1, name: 'Settings', hidden: true }),
    ).toBeInTheDocument();
  });
});

async function openTransfer(user: ReturnType<typeof userEvent.setup>, card: HTMLElement) {
  await user.click(within(card).getByRole('button', { name: 'Transfer ownership' }));
  const dialog = await screen.findByRole('dialog', { name: 'Transfer ownership' });
  const form = within(dialog).getByRole('form', { name: 'Transfer ownership' });
  return { dialog, form };
}

describe('transfer ownership', () => {
  it('offers only admins and agents other than the caller', async () => {
    const user = userEvent.setup();
    setup();
    const { card } = await openSettings();
    const { form } = await openTransfer(user, card);
    const options = within(within(form).getByLabelText(/^new owner/i)).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      'Choose a member',
      'Jonah Reyes (Agent) · jonah@brightwave.test',
      'Priya Nair (Admin) · priya@brightwave.test',
    ]);
    // Neither the caller (an owner) nor the co-owner is offered.
    expect(options.some((o) => o.getAttribute('value') === ME)).toBe(false);
    expect(options.some((o) => o.getAttribute('value') === CO_OWNER_ID)).toBe(false);
  });

  it('validates before sending, then transfers and shows the caller as an admin', async () => {
    const user = userEvent.setup();
    const { setSession, writes } = setup({
      routes: {
        'POST /api/v1/organization/transfer-ownership': () => new Response(null, { status: 204 }),
      },
    });
    const { card } = await openSettings();
    const { form } = await openTransfer(user, card);
    await user.click(within(form).getByRole('button', { name: 'Transfer ownership' }));
    expect(within(form).getByLabelText(/^new owner/i)).toHaveAccessibleDescription(
      'Choose a member',
    );
    expect(within(form).getByLabelText(/^your current password/i)).toHaveAccessibleDescription(
      'Enter your current password',
    );
    expect(writes('POST', '/api/v1/organization/transfer-ownership')).toHaveLength(0);

    await user.selectOptions(within(form).getByLabelText(/^new owner/i), AGENT_ID);
    await user.type(within(form).getByLabelText(/^your current password/i), PASSWORD);
    setSession(sessionAs('ADMIN'));
    await user.click(within(form).getByRole('button', { name: 'Transfer ownership' }));

    expect(
      await screen.findByText('Jonah Reyes is now the owner. You’re an admin.'),
    ).toBeInTheDocument();
    const posts = writes('POST', '/api/v1/organization/transfer-ownership');
    expect(posts.map(([, init]) => bodyOf(init))).toEqual([
      { userId: AGENT_ID, currentPassword: PASSWORD },
    ]);
    // As an admin now, the owner-only actions are gone.
    await waitFor(() =>
      expect(within(card).queryByRole('button', { name: 'Delete organization' })).toBeNull(),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows a wrong password on its field and clears it', async () => {
    const user = userEvent.setup();
    setup({
      routes: {
        'POST /api/v1/organization/transfer-ownership': () =>
          problem(400, 'VALIDATION_FAILED', {
            errors: [{ path: 'body.currentPassword', message: 'Incorrect password' }],
          }),
      },
    });
    const { card } = await openSettings();
    const { form } = await openTransfer(user, card);
    await user.selectOptions(within(form).getByLabelText(/^new owner/i), ADMIN_ID);
    const password = within(form).getByLabelText(/^your current password/i);
    await user.type(password, 'wrong password');
    await user.click(within(form).getByRole('button', { name: 'Transfer ownership' }));
    await waitFor(() => expect(password).toHaveAccessibleDescription('Incorrect password'));
    expect(password).toHaveValue('');
    await waitFor(() => expect(password).toHaveFocus());
  });

  it('shows other failures as an alert, and forgets the password when cancelled', async () => {
    const user = userEvent.setup();
    setup({
      routes: {
        'POST /api/v1/organization/transfer-ownership': () => problem(429, 'RATE_LIMITED'),
      },
    });
    const { card } = await openSettings();
    let { dialog, form } = await openTransfer(user, card);
    await user.selectOptions(within(form).getByLabelText(/^new owner/i), ADMIN_ID);
    await user.type(within(form).getByLabelText(/^your current password/i), PASSWORD);
    await user.click(within(form).getByRole('button', { name: 'Transfer ownership' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/too many attempts/i);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    ({ dialog, form } = await openTransfer(user, card));
    expect(within(form).getByLabelText(/^your current password/i)).toHaveValue('');
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('is unavailable, with the reason, when there is nobody to transfer to', async () => {
    setup({ members: { data: [MEMBERS.data[0]] } });
    const { card } = await openSettings();
    await waitFor(() =>
      expect(within(card).getByRole('button', { name: 'Transfer ownership' })).toBeDisabled(),
    );
    expect(within(card).getByText(/invite someone first/i)).toBeInTheDocument();
  });
});

async function openDelete(user: ReturnType<typeof userEvent.setup>, card: HTMLElement) {
  await user.click(within(card).getByRole('button', { name: 'Delete organization' }));
  const dialog = await screen.findByRole('dialog', { name: 'Delete Brightwave Energy?' });
  const form = within(dialog).getByRole('form', { name: 'Delete organization' });
  return { dialog, form };
}

describe('delete organization', () => {
  it('warns when this is the only organization the user belongs to', async () => {
    const user = userEvent.setup();
    setup({
      session: { ...SIGNED_IN_SESSION, organizations: SIGNED_IN_SESSION.organizations.slice(0, 1) },
    });
    const { card } = await openSettings();
    const { dialog } = await openDelete(user, card);
    expect(within(dialog).getByText('This is your only organization')).toBeInTheDocument();
    expect(dialog).toHaveTextContent(ONLY_ORGANIZATION_WARNING('deleting'));
  });

  it('shows no such warning when the user belongs to another organization', async () => {
    const user = userEvent.setup();
    setup();
    const { card } = await openSettings();
    const { dialog } = await openDelete(user, card);
    expect(within(dialog).queryByText('This is your only organization')).toBeNull();
  });

  it('explains what is deleted and enables the button only for the exact name', async () => {
    const user = userEvent.setup();
    setup();
    const { card } = await openSettings();
    const { dialog, form } = await openDelete(user, card);
    expect(dialog).toHaveTextContent(/tickets and their messages, customers/i);
    expect(dialog).toHaveTextContent(/can’t be undone/i);
    const submit = within(form).getByRole('button', { name: 'Delete organization' });
    const name = within(form).getByLabelText(/to confirm/i);
    expect(submit).toBeDisabled();
    await user.type(name, 'brightwave energy');
    expect(submit).toBeDisabled();
    await user.clear(name);
    await user.type(name, '  Brightwave Energy ');
    expect(submit).toBeEnabled();
  });

  it('deletes with the typed name and password, then shows the organization chooser', async () => {
    const user = userEvent.setup();
    const { setSession, writes } = setup({
      routes: { 'DELETE /api/v1/organization': () => new Response(null, { status: 204 }) },
    });
    const { card, router } = await openSettings();
    const { form } = await openDelete(user, card);
    await user.type(within(form).getByLabelText(/to confirm/i), 'Brightwave Energy');
    await user.type(within(form).getByLabelText(/^your current password/i), PASSWORD);
    setSession(WITHOUT_ACTIVE);
    await user.click(within(form).getByRole('button', { name: 'Delete organization' }));

    expect(await screen.findByText('Choose an organization')).toBeInTheDocument();
    expect(writes('DELETE', '/api/v1/organization').map(([, init]) => bodyOf(init))).toEqual([
      { confirmationName: 'Brightwave Energy', currentPassword: PASSWORD },
    ]);
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'));
    const storage = (area: Storage) =>
      Array.from({ length: area.length }, (_, i) => area.getItem(area.key(i) ?? '') ?? '').join();
    const stored = storage(localStorage) + storage(sessionStorage);
    expect(stored).not.toContain(PASSWORD);
  });

  it('requires the password before sending', async () => {
    const user = userEvent.setup();
    const { writes } = setup();
    const { card } = await openSettings();
    const { form } = await openDelete(user, card);
    await user.type(within(form).getByLabelText(/to confirm/i), 'Brightwave Energy');
    await user.click(within(form).getByRole('button', { name: 'Delete organization' }));
    expect(within(form).getByLabelText(/^your current password/i)).toHaveAccessibleDescription(
      'Enter your current password',
    );
    expect(writes('DELETE', '/api/v1/organization')).toHaveLength(0);
  });

  it('shows the server’s field errors and other failures, keeping the organization', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    setup({
      routes: {
        'DELETE /api/v1/organization': () =>
          ++attempt === 1
            ? problem(400, 'VALIDATION_FAILED', {
                errors: [
                  { path: 'body.confirmationName', message: 'That isn’t the organization’s name' },
                ],
              })
            : problem(403, 'FORBIDDEN', { detail: 'Only an owner can delete the organization.' }),
      },
    });
    const { card } = await openSettings();
    const { dialog, form } = await openDelete(user, card);
    const name = within(form).getByLabelText(/to confirm/i);
    await user.type(name, 'Brightwave Energy');
    await user.type(within(form).getByLabelText(/^your current password/i), PASSWORD);
    await user.click(within(form).getByRole('button', { name: 'Delete organization' }));
    await waitFor(() =>
      expect(name).toHaveAccessibleDescription('That isn’t the organization’s name'),
    );
    await user.type(name, ' ');
    await user.click(within(form).getByRole('button', { name: 'Delete organization' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/only an owner/i);
    expect(
      screen.getByRole('heading', { level: 1, name: 'Settings', hidden: true }),
    ).toBeInTheDocument();
  });
});

describe('focus returns to the opening button', () => {
  it.each(['Delete organization', 'Transfer ownership', 'Leave organization'])(
    'after closing the %s dialog with Escape',
    async (name) => {
      const user = userEvent.setup();
      setup();
      const { card } = await openSettings();
      const button = within(card).getByRole('button', { name });
      await waitFor(() => expect(button).toBeEnabled());
      await user.click(button);
      expect(
        await screen.findByRole(name === 'Leave organization' ? 'alertdialog' : 'dialog'),
      ).toBeInTheDocument();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(button).toHaveFocus());
    },
  );
});
