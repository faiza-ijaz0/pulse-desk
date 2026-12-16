import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The database context (Phase 3, M2): who a query runs for, carried by AsyncLocalStorage and
 * applied to PostgreSQL as transaction-local settings (`app.org_id`, `app.user_id`) that
 * row-level security policies read. See docs/architecture/data-model.md ("Database context").
 *
 * - `none`: nothing established yet (before authentication, or outside any scope).
 * - `user`: a signed-in user acting outside any one organization (their own memberships).
 * - `tenant`: work for one organization, on behalf of a user or (userId null) of the system.
 * - `system`: one of a closed list of cross-tenant or tenant-less operations.
 */
export type DbContext =
  | { readonly kind: 'none' }
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'tenant'; readonly organizationId: string; readonly userId: string | null }
  | { readonly kind: 'system'; readonly operation: SystemOperation };

/** The only system operations there are. Adding one is a reviewed change to this list. */
export const SYSTEM_OPERATIONS = [
  'sla-sweep-discovery',
  'auto-close-discovery',
  'sla-pause-gate',
  'invitation-by-token',
  'signup',
  'session-cleanup',
  'jobs',
  'seed',
  'health',
] as const;
export type SystemOperation = (typeof SYSTEM_OPERATIONS)[number];

const SYSTEM_OPERATION_SET: ReadonlySet<string> = new Set(SYSTEM_OPERATIONS);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Contexts made here: runWithDbContext accepts no other object, so none can be forged. */
const issued = new WeakSet<object>();
function issue(context: DbContext): DbContext {
  issued.add(Object.freeze(context));
  return context;
}

export const NO_CONTEXT: DbContext = issue({ kind: 'none' });

/** Whether `context` was made by dbContext.* (or is NO_CONTEXT). */
export function isIssuedDbContext(context: unknown): context is DbContext {
  return typeof context === 'object' && context !== null && issued.has(context);
}

/** A misuse of the context API: an invalid context or a transition that isn't allowed. */
export class DbContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbContextError';
  }
}

/** A database operation that ran (or tried to) without the context it needs. */
export class DbContextViolationError extends Error {
  constructor(readonly violation: DbContextViolation) {
    super(
      `Database context violation: ${violation.model ?? 'raw'}.${violation.operation} ` +
        `${violation.reason} (context: ${violation.contextKind})`,
    );
    this.name = 'DbContextViolationError';
  }
}

export type DbContextViolation = {
  model: string | undefined;
  operation: string;
  contextKind: DbContext['kind'];
  reason: string;
};

function requireUuid(label: string, value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new DbContextError(`${label} must be a UUID.`);
  }
  return value.toLowerCase();
}

/** Context constructors: the only way to build one, so every context is validated. */
export const dbContext = {
  user(userId: string): DbContext {
    return issue({ kind: 'user', userId: requireUuid('userId', userId) });
  },
  tenant(organizationId: string, userId: string | null): DbContext {
    return issue({
      kind: 'tenant',
      organizationId: requireUuid('organizationId', organizationId),
      userId: userId === null ? null : requireUuid('userId', userId),
    });
  },
  system(operation: SystemOperation): DbContext {
    if (!SYSTEM_OPERATION_SET.has(operation)) {
      throw new DbContextError(`"${operation}" is not an allowlisted system operation.`);
    }
    return issue({ kind: 'system', operation });
  },
};

type Store = {
  readonly context: DbContext;
  readonly inTransaction: boolean;
  /** Set only around the client's own statements (transaction characteristics). */
  readonly internal?: boolean;
};
const storage = new AsyncLocalStorage<Store>();

/** The context of the current async scope; `none` outside every scope. */
export function currentDbContext(): DbContext {
  return storage.getStore()?.context ?? NO_CONTEXT;
}

/** Whether the current scope is inside a transaction opened through the database client. */
export function inDbTransaction(): boolean {
  return storage.getStore()?.inTransaction ?? false;
}

function sameContext(a: DbContext, b: DbContext): boolean {
  switch (a.kind) {
    case 'none':
      return b.kind === 'none';
    case 'user':
      return b.kind === 'user' && b.userId === a.userId;
    case 'tenant':
      return b.kind === 'tenant' && b.organizationId === a.organizationId && b.userId === a.userId;
    case 'system':
      return b.kind === 'system' && b.operation === a.operation;
  }
}

/**
 * Whether `next` may be entered inside `current`. Contexts only narrow toward one organization;
 * none is ever switched silently:
 * - from `none`: anything;
 * - from `user`: the same user, that user in one organization, or an allowlisted system step
 *   (e.g. finding an invitation by its token before joining its organization);
 * - from `tenant`: only the same tenant (never another organization, user or kind);
 * - from `system`: the same operation, or one organization's work (e.g. a sweep's candidate);
 * - inside a transaction: only the context the transaction was opened with.
 */
export function transitionError(
  current: DbContext,
  next: DbContext,
  inTransaction: boolean,
): string | null {
  if (sameContext(current, next)) return null;
  if (inTransaction) {
    return 'The context cannot change inside a transaction: its settings are already applied.';
  }
  switch (current.kind) {
    case 'none':
      return null;
    case 'user':
      if (next.kind === 'tenant' && next.userId === current.userId) return null;
      if (next.kind === 'system') return null;
      return next.kind === 'tenant'
        ? 'A user context may only enter a tenant context for the same user.'
        : `A user context cannot switch to ${next.kind === 'user' ? 'another user' : 'no context'}.`;
    case 'tenant':
      return next.kind === 'tenant' && next.organizationId !== current.organizationId
        ? 'A tenant context cannot switch to another organization.'
        : `A tenant context cannot switch to a ${next.kind} context.`;
    case 'system':
      if (next.kind === 'tenant') return null;
      return next.kind === 'system'
        ? 'A system operation cannot switch to another system operation.'
        : `A system context cannot switch to a ${next.kind} context.`;
  }
}

/**
 * Runs `fn` in `context`, and awaits it inside the scope: Prisma promises are lazy (a query
 * starts when it is awaited), so returning one unawaited would run it outside the context.
 * Work `fn` starts but does not await is not covered; await everything before returning.
 */
export async function runWithDbContext<T>(
  context: DbContext,
  fn: () => T | PromiseLike<T>,
): Promise<T> {
  const store = enterableStore(context);
  return storage.run(store, async () => await fn());
}

/**
 * Validates `context` for entry from the current scope (made by dbContext.*, an allowed
 * transition) and returns its store; throws DbContextError otherwise.
 */
function enterableStore(context: DbContext): Store {
  if (!isIssuedDbContext(context)) {
    throw new DbContextError('A database context must be made with dbContext.user/tenant/system.');
  }
  const outer = storage.getStore();
  const problem = transitionError(
    outer?.context ?? NO_CONTEXT,
    context,
    outer?.inTransaction ?? false,
  );
  if (problem !== null) throw new DbContextError(problem);
  return { context, inTransaction: outer?.inTransaction ?? false };
}

/**
 * Runs `fn` synchronously in `context` and returns its result as is: for a framework
 * continuation, such as Express's `next`, that hands control on rather than returning the
 * work. Everything `fn` starts (later middleware, route handlers, error handlers, their
 * promises and timers) runs in the context, which lasts as long as that work does, not just
 * until `fn` returns; nothing outside `fn` ever sees it. Validation and transition rules are
 * those of runWithDbContext, checked before `fn` runs.
 */
export function continueInDbContext<T>(context: DbContext, fn: () => T): T {
  return storage.run(enterableStore(context), fn);
}

/** For the database client: runs `fn` marked as inside a transaction, in the current context. */
export function runInDbTransactionScope<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ context: currentDbContext(), inTransaction: true }, async () => await fn());
}

/** For the database client: runs one of its own statements, which context checks skip. */
export function runInternalDbStatement<T>(fn: () => PromiseLike<T>): Promise<T> {
  const outer = storage.getStore();
  return storage.run(
    {
      context: outer?.context ?? NO_CONTEXT,
      inTransaction: outer?.inTransaction ?? false,
      internal: true,
    },
    async () => await fn(),
  );
}

/** Whether the operation being run is one of the client's own statements. */
export function isInternalDbStatement(): boolean {
  return storage.getStore()?.internal === true;
}

/** The transaction-local settings a context applies ('' means "not set": policies fail closed). */
export function settingsFor(context: DbContext): { organizationId: string; userId: string } {
  switch (context.kind) {
    case 'tenant':
      return { organizationId: context.organizationId, userId: context.userId ?? '' };
    case 'user':
      return { organizationId: '', userId: context.userId };
    case 'system':
    case 'none':
      return { organizationId: '', userId: '' };
  }
}

/** Whether a context sets anything (system and none leave both settings unset). */
export function appliesSettings(context: DbContext): boolean {
  return context.kind === 'tenant' || context.kind === 'user';
}

/**
 * Models that will never have row-level security: they need no context. Every other model
 * (including any added later) does, so a new table fails closed rather than open.
 */
export const CONTEXT_FREE_MODELS: ReadonlySet<string> = new Set([
  'User',
  'Session',
  'SlaPauseGate',
  'JobSchedule',
  'JobRun',
]);

/** Models a user context may read across its own organizations (membership policy branch). */
const USER_CONTEXT_MODELS: ReadonlySet<string> = new Set(['Membership', 'Organization']);
/** Everything a user context may reach: its own models and the context-free ones. */
const USER_REACHABLE_MODELS: ReadonlySet<string> = new Set([
  ...CONTEXT_FREE_MODELS,
  ...USER_CONTEXT_MODELS,
]);

/**
 * Every relation field in prisma/schema.prisma, as model → field → related model.
 * db-context.test.ts compares it with the schema, so a new relation can't be missed.
 */
export const MODEL_RELATIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  User: {
    memberships: 'Membership',
    sessions: 'Session',
    messages: 'Message',
    ticketEvents: 'TicketEvent',
    auditLogs: 'AuditLog',
    invitations: 'Invitation',
    acceptedInvitations: 'Invitation',
  },
  Session: { user: 'User' },
  SlaPauseGate: {},
  Organization: {
    memberships: 'Membership',
    teams: 'Team',
    customers: 'Customer',
    tickets: 'Ticket',
    slaPolicies: 'SlaPolicy',
    tags: 'Tag',
    invitations: 'Invitation',
    auditLogs: 'AuditLog',
  },
  Membership: {
    organization: 'Organization',
    user: 'User',
    assignedTickets: 'Ticket',
    teamMemberships: 'TeamMember',
  },
  Invitation: { organization: 'Organization', invitedBy: 'User', acceptedBy: 'User' },
  Team: { organization: 'Organization', members: 'TeamMember', tickets: 'Ticket' },
  TeamMember: { team: 'Team', membership: 'Membership' },
  Customer: { organization: 'Organization', tickets: 'Ticket', messages: 'Message' },
  SlaPolicy: { organization: 'Organization', targets: 'SlaTarget', tickets: 'Ticket' },
  SlaTarget: { policy: 'SlaPolicy' },
  Ticket: {
    organization: 'Organization',
    customer: 'Customer',
    assignee: 'Membership',
    team: 'Team',
    slaPolicy: 'SlaPolicy',
    messages: 'Message',
    events: 'TicketEvent',
    tags: 'TicketTag',
  },
  Message: { ticket: 'Ticket', authorUser: 'User', authorCustomer: 'Customer' },
  Tag: { organization: 'Organization', tickets: 'TicketTag' },
  TicketTag: { ticket: 'Ticket', tag: 'Tag' },
  TicketEvent: { ticket: 'Ticket', actor: 'User' },
  AuditLog: { organization: 'Organization', actor: 'User' },
  OrganizationDeletion: {},
  JobSchedule: { currentRun: 'JobRun', runs: 'JobRun' },
  JobRun: { schedule: 'JobSchedule', currentOf: 'JobSchedule' },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The first relation (as `Model.field`) that `args` reaches outside `allowed`, anywhere in
 * the arguments: select, include, _count, where (AND/OR/NOT, some/every/none, is/isNot),
 * orderBy, cursor and nested writes (create, connect, update, upsert, delete, …). A key that
 * names a relation of the current model moves the walk to the related model; any other key
 * (an operator, a scalar filter) keeps the current one. `relation: false` reaches nothing.
 */
function reachedOutside(model: string, node: unknown, allowed: ReadonlySet<string>): string | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = reachedOutside(model, item, allowed);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isPlainObject(node)) return null;
  const relations = MODEL_RELATIONS[model] ?? {};
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined || value === null || value === false) continue;
    const target = Object.hasOwn(relations, key) ? relations[key] : undefined;
    if (target !== undefined) {
      if (!allowed.has(target)) return `${model}.${key}`;
      const found = reachedOutside(target, value, allowed);
      if (found !== null) return found;
    } else {
      const found = reachedOutside(model, value, allowed);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Why an operation may not run in `context`, or null if it may. Raw SQL can't be analysed, so
 * it needs some context (a system operation, for tenant-less statements such as `SELECT 1`).
 */
export function contextViolation(
  model: string | undefined,
  args: unknown,
  context: DbContext,
): string | null {
  if (context.kind === 'tenant' || context.kind === 'system') return null;
  const kind: string = context.kind;
  if (kind !== 'none' && kind !== 'user') return 'has an invalid database context';
  if (model === undefined) {
    return context.kind === 'none' ? 'is raw SQL without a database context' : null;
  }
  const allowed = context.kind === 'none' ? CONTEXT_FREE_MODELS : USER_REACHABLE_MODELS;
  if (!allowed.has(model)) {
    return context.kind === 'none'
      ? 'needs a tenant context'
      : 'needs a tenant context, not a user context';
  }
  const reached = reachedOutside(model, args, allowed);
  if (reached === null) return null;
  return context.kind === 'none'
    ? `reaches ${reached} (row-level secured) without a database context`
    : `reaches ${reached}, which needs a tenant context`;
}
