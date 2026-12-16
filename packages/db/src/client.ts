import { PrismaPg } from '@prisma/adapter-pg';
import {
  DbContextViolationError,
  appliesSettings,
  contextViolation,
  currentDbContext,
  isInternalDbStatement,
  runInDbTransactionScope,
  runInternalDbStatement,
  settingsFor,
  type DbContext,
  type DbContextViolation,
} from './db-context.ts';
import { PrismaClient } from './generated/prisma/client.ts';
import {
  TenantScopeViolationError,
  tenantScopeViolation,
  type TenantGuardMode,
  type TenantScopeViolation,
} from './tenant-guard.ts';
import {
  characteristicStatements,
  prismaOptions,
  type TransactionOptions,
} from './transaction-options.ts';

/**
 * The database context (Phase 3, M2; docs/architecture/data-model.md, "Database context").
 * Omitted, the client is inert: no checks run and no settings are applied, exactly as before.
 */
export type DbContextOptions = {
  /** `on`: apply the context's settings to every query. `off`: apply nothing. */
  apply: 'on' | 'off';
  /** A missing or wrong context: `enforce` throws; `log` reports it and runs the query anyway. */
  violations: 'enforce' | 'log';
  /** Receives each violation in `log` mode (default: a process warning). */
  onViolation?: (violation: DbContextViolation) => void;
};

export type CreatePrismaClientOptions = {
  connectionString: string;
  /**
   * Queries against tenant-scoped models that are not filtered by organizationId:
   * `enforce` (or true) throws, `log` reports and runs the query unchanged, `off` (or false)
   * skips the check. Defaults to `enforce` outside production and `off` in production.
   */
  tenantGuard?: boolean | TenantGuardMode;
  /** Receives each tenant guard violation in `log` mode (default: a process warning). */
  onTenantScopeViolation?: (violation: TenantScopeViolation) => void;
  /** Connection pool size (pg's default of 10 when omitted). */
  maxConnections?: number;
  dbContext?: DbContextOptions;
};

/** Every query's context settings, in one statement. */
function setContext(client: { $executeRaw: PrismaClient['$executeRaw'] }, context: DbContext) {
  const { organizationId, userId } = settingsFor(context);
  return client.$executeRaw`SELECT set_config('app.org_id', ${organizationId}, true), set_config('app.user_id', ${userId}, true)`;
}

/**
 * Whether Prisma runs this operation inside a transaction (interactive or batch). Prisma
 * 7.10 passes this to query extensions as `__internalParams.transaction`; it is not public
 * API, so packages/db/test/db-context.int.test.ts pins it (operations of one transaction
 * must share its transaction ID): an upgrade that changes it fails there, not in production.
 */
function inPrismaTransaction(params: object): boolean {
  const internal = (params as { __internalParams?: { transaction?: unknown } }).__internalParams;
  return internal?.transaction !== undefined;
}

/** Whether options carry characteristics; invalid ones count, so the runner rejects them. */
function hasCharacteristics(options: TransactionOptions | undefined): boolean {
  try {
    return characteristicStatements(options).length > 0;
  } catch {
    return true;
  }
}

function defaultReport(violation: DbContextViolation): void {
  process.emitWarning(new DbContextViolationError(violation).message, {
    code: 'PULSEDESK_DB_CONTEXT',
  });
}

function defaultGuardReport(violation: TenantScopeViolation): void {
  const { model, operation, reason } = violation;
  process.emitWarning(new TenantScopeViolationError(model, operation, reason).message, {
    code: 'PULSEDESK_TENANT_GUARD',
  });
}

function guardMode(option: unknown): TenantGuardMode {
  if (option === undefined) return process.env.NODE_ENV === 'production' ? 'off' : 'enforce';
  if (option === true) return 'enforce';
  if (option === false) return 'off';
  if (option === 'enforce' || option === 'log' || option === 'off') return option;
  throw new TypeError('tenantGuard must be enforce, log or off.');
}

function violationsMode(mode: DbContextOptions | undefined): DbContextOptions | undefined {
  if (mode === undefined) return undefined;
  // A mistyped mode must never pass as "neither": that would silently skip enforcement.
  const { apply, violations } = mode as { apply: unknown; violations: unknown };
  if (apply !== 'on' && apply !== 'off') {
    throw new TypeError('dbContext.apply must be on or off.');
  }
  if (violations !== 'enforce' && violations !== 'log') {
    throw new TypeError('dbContext.violations must be enforce or log.');
  }
  return mode;
}

function extendClient(
  base: PrismaClient,
  guard: TenantGuardMode,
  onGuardViolation: (violation: TenantScopeViolation) => void,
  mode: DbContextOptions | undefined,
) {
  const report = (violation: DbContextViolation) => {
    if (mode?.violations === 'enforce') throw new DbContextViolationError(violation);
    (mode?.onViolation ?? defaultReport)(violation);
  };
  const checkTenantScope = (model: string, operation: string, args: unknown) => {
    const violation = tenantScopeViolation(model, operation, args);
    if (violation === null) return;
    if (guard === 'enforce') {
      throw new TenantScopeViolationError(violation.model, violation.operation, violation.reason);
    }
    onGuardViolation(violation);
  };

  return base.$extends({
    name: 'tenant-context',
    query: {
      $allOperations(params) {
        const { model, operation, query } = params;
        const args = params.args as unknown;
        // Isolation layer 2 (tenant-guard.ts): unchanged, model operations only.
        if (guard !== 'off' && model !== undefined) checkTenantScope(model, operation, args);
        if (!mode || isInternalDbStatement()) return query(args);

        const context = currentDbContext();
        const reason = contextViolation(model, args, context);
        if (reason !== null) report({ model, operation, contextKind: context.kind, reason });

        // Inside a transaction the router already applied the context; standalone operations
        // get their own: [set_config, query] in one batch transaction on one connection.
        if (mode.apply === 'off' || !appliesSettings(context) || inPrismaTransaction(params)) {
          return query(args);
        }
        return base
          .$transaction([setContext(base, context), query(args) as never])
          .then(([, result]) => result);
      },
    },
  });
}

type ExtendedClient = ReturnType<typeof extendClient>;
/** The client handed to an interactive transaction callback. */
export type TransactionClient = Parameters<Parameters<ExtendedClient['$transaction']>[0]>[0];

type TransactionRunner = <T>(
  fn: (tx: TransactionClient) => Promise<T>,
  options?: TransactionOptions,
) => Promise<T>;

/**
 * The database client. It is never the bare Prisma client: `$transaction` is routed through
 * the context-aware path (one real transaction, context applied first), and `$extends` is
 * refused because an extended copy would not be routed.
 */
export function createPrismaClient({
  connectionString,
  tenantGuard,
  onTenantScopeViolation,
  maxConnections,
  dbContext,
}: CreatePrismaClientOptions) {
  const mode = violationsMode(dbContext);
  const guard = guardMode(tenantGuard);
  const base = new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      ...(maxConnections !== undefined && { max: maxConnections }),
    }),
  });
  const extended = extendClient(base, guard, onTenantScopeViolation ?? defaultGuardReport, mode);

  const runTransaction: TransactionRunner = (fn, options = {}) => {
    let statements: string[];
    try {
      statements = characteristicStatements(options); // validated before any connection
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const context = currentDbContext();
    const apply = mode?.apply === 'on' && appliesSettings(context);
    // Order (proven in the M2.0 spike): Prisma opens the transaction with its isolation level;
    // then READ ONLY and SET LOCAL; then the context; then the callback, awaited inside.
    const open = () =>
      extended.$transaction(async (tx) => {
        for (const statement of statements) {
          await runInternalDbStatement(() => tx.$executeRawUnsafe(statement));
        }
        if (apply) await setContext(tx, context);
        return await fn(tx);
      }, prismaOptions(options));
    return mode ? runInDbTransactionScope(open) : open();
  };

  const routedTransaction = (
    operations: unknown,
    options?: TransactionOptions,
  ): Promise<unknown> => {
    if (typeof operations === 'function') {
      // Inert and without characteristics: exactly Prisma's own call. Otherwise the ordered
      // path (isolation level → characteristics → context → callback).
      const plain = !mode && !hasCharacteristics(options);
      return plain
        ? extended.$transaction(operations as never, prismaOptions(options))
        : runTransaction(operations as (tx: TransactionClient) => Promise<unknown>, options);
    }
    if (!Array.isArray(operations)) {
      return Promise.reject(new TypeError('$transaction takes a function or an array.'));
    }
    if (hasCharacteristics(options)) {
      return Promise.reject(
        new TypeError('Transaction characteristics need an interactive transaction (a function).'),
      );
    }
    const context = currentDbContext();
    if (mode?.apply !== 'on' || !appliesSettings(context)) {
      return extended.$transaction(operations as never, prismaOptions(options));
    }
    return extended
      .$transaction(
        [setContext(extended, context), ...(operations as never[])],
        prismaOptions(options),
      )
      .then((results: unknown[]) => results.slice(1));
  };

  const refuseExtends = () => {
    throw new Error(
      'The database client cannot be extended: a copy would bypass its transaction routing.',
    );
  };

  const client = new Proxy(extended, {
    get(target, property) {
      if (property === '$transaction') return routedTransaction;
      if (property === '$extends') return refuseExtends;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return client;
}

export type Database = ReturnType<typeof createPrismaClient>;

/**
 * The approved way to open an interactive transaction (apps/api may not call `$transaction`
 * directly; ESLint enforces it). It goes through the client's routed `$transaction`, which
 * applies, in order: Prisma's isolation level, the characteristics (`readOnly`, `SET LOCAL`
 * timeouts), the database context, then `fn`. Going through `db.$transaction` (rather than
 * around it) keeps test doubles that wrap the client working.
 */
export function runTransaction<T>(
  db: Pick<Database, '$transaction'>,
  fn: (tx: TransactionClient) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const routed = db.$transaction as unknown as (
    fn: (tx: TransactionClient) => Promise<T>,
    options?: TransactionOptions,
  ) => Promise<T>;
  return routed.call(db, fn, options);
}
