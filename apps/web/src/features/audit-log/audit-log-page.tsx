import { hasPermission, type AuditEntry } from '@pulsedesk/shared';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ScrollText, ShieldAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { useSearchParams } from 'react-router';
import { EmptyState, ErrorState, PageHeader } from '@/components/common/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/misc';
import { NativeSelect } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { describeAuthError } from '@/features/auth/form-helpers';
import { SESSION_QUERY_KEY, useActiveSession } from '@/features/auth/session';
import { useMemberOptions } from '@/features/tickets/api';
import { ApiError } from '@/lib/api-client';
import { formatDateTime, formatRelative } from '@/lib/format-time';
import { cn } from '@/lib/utils';
import { useAuditLog } from './api';
import { ACTION_LABELS, CATEGORY_LABELS, describeEntry, detailRows } from './describe';
import {
  actionsFor,
  filtersFromSearchParams,
  filtersToSearchParams,
  hasActiveFilters,
  rangeError,
  type AuditFilters,
} from './filters';

const TARGET_TYPE_LABELS: Record<NonNullable<AuditEntry['target']>['type'], string> = {
  Organization: 'Organization',
  Membership: 'Member',
  Invitation: 'Invitation',
  Team: 'Team',
  Tag: 'Tag',
  Customer: 'Customer',
  SlaPolicy: 'SLA policy',
};

/** Who acted, by current name. Who tried a refused invitation is never shown. */
function Who({ entry }: { entry: AuditEntry }) {
  if (entry.details.type === 'invitation.accept_refused') {
    return <span className="text-muted-foreground">Someone outside the organization</span>;
  }
  if (!entry.actor) return <span className="text-muted-foreground">A deleted account</span>;
  return (
    <span className="grid min-w-0">
      <span className="truncate font-medium">
        {entry.actor.currentName}
        <span className="sr-only"> (current name)</span>
      </span>
      <span className="truncate text-xs text-muted-foreground">{entry.actor.currentEmail}</span>
    </span>
  );
}

function Target({ entry }: { entry: AuditEntry }) {
  if (!entry.target) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="grid min-w-0 justify-items-start gap-0.5">
      <Badge>{TARGET_TYPE_LABELS[entry.target.type]}</Badge>
      <span className="truncate">{entry.target.label ?? 'No longer exists'}</span>
    </span>
  );
}

function When({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={formatDateTime(iso)} className="whitespace-nowrap">
      {formatRelative(iso)}
    </time>
  );
}

function EntryRow({ entry }: { entry: AuditEntry }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const rows = detailRows(entry);
  const title =
    entry.details.type === 'unknown' ? 'Other activity' : ACTION_LABELS[entry.details.type];

  return (
    <>
      <TableRow className="align-top">
        <TableCell className="hidden w-32 text-sm text-muted-foreground sm:table-cell">
          <When iso={entry.createdAt} />
        </TableCell>
        <TableCell className="hidden w-52 max-w-52 text-sm md:table-cell">
          <Who entry={entry} />
        </TableCell>
        <TableCell className="min-w-0 text-sm">
          <p className="text-xs font-medium text-muted-foreground">{title}</p>
          <p className="mt-0.5">{describeEntry(entry)}</p>
          {/* On small screens the other columns fold into this one. */}
          <div className="mt-1.5 grid gap-1 text-xs text-muted-foreground md:hidden">
            <span className="sm:hidden">
              <When iso={entry.createdAt} />
            </span>
            <span>
              By <Who entry={entry} />
            </span>
          </div>
        </TableCell>
        <TableCell className="hidden w-48 max-w-48 text-sm lg:table-cell">
          <Target entry={entry} />
        </TableCell>
        <TableCell className="w-10 text-right">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-expanded={open}
            aria-controls={detailsId}
            aria-label={`${open ? 'Hide' : 'Show'} details: ${title}`}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronDown
              aria-hidden="true"
              className={cn('transition-transform', open && 'rotate-180')}
            />
          </Button>
        </TableCell>
      </TableRow>
      <TableRow
        id={detailsId}
        hidden={!open}
        className="bg-surface-sunken/50 hover:bg-surface-sunken/50"
      >
        <TableCell colSpan={5} className="text-sm">
          {open && (
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
              <dt className="text-muted-foreground">Target</dt>
              <dd>
                <Target entry={entry} />
              </dd>
              {rows.map((row) => (
                <div key={row.label} className="contents">
                  <dt className="text-muted-foreground">{row.label}</dt>
                  <dd className="break-words">{row.value}</dd>
                </div>
              ))}
              <dt className="text-muted-foreground">When</dt>
              <dd>{formatDateTime(entry.createdAt)}</dd>
              {entry.requestId && (
                <>
                  <dt className="text-muted-foreground">Request ID</dt>
                  <dd className="font-mono text-xs break-all">{entry.requestId}</dd>
                </>
              )}
            </dl>
          )}
        </TableCell>
      </TableRow>
    </>
  );
}

function FiltersBar({
  filters,
  onChange,
}: {
  filters: AuditFilters;
  onChange: (next: AuditFilters) => void;
}) {
  const members = useMemberOptions();
  const error = rangeError(filters);
  // `undefined` clears a filter.
  const set = (patch: { [K in keyof AuditFilters]?: AuditFilters[K] | undefined }) => {
    // Through the same parser as the URL: empty values drop out and everything is re-checked.
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...filters, ...patch })) {
      if (value) params.set(key, value);
    }
    onChange(filtersFromSearchParams(params));
  };

  return (
    <form
      aria-label="Filter the audit log"
      onSubmit={(event) => event.preventDefault()}
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[repeat(5,minmax(0,1fr))_auto] lg:items-end"
    >
      <Field label="Category">
        {(control) => (
          <NativeSelect
            {...control}
            value={filters.category ?? ''}
            onChange={(e) => {
              const category = (e.target.value || undefined) as AuditFilters['category'];
              // An action from another category no longer applies.
              const action =
                filters.action && actionsFor(category).includes(filters.action)
                  ? filters.action
                  : undefined;
              set({ category, action });
            }}
          >
            <option value="">All categories</option>
            {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label="Action">
        {(control) => (
          <NativeSelect
            {...control}
            value={filters.action ?? ''}
            onChange={(e) =>
              set({ action: (e.target.value || undefined) as AuditFilters['action'] })
            }
          >
            <option value="">All actions</option>
            {actionsFor(filters.category).map((action) => (
              <option key={action} value={action}>
                {ACTION_LABELS[action]}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label="Who">
        {(control) => (
          <NativeSelect
            {...control}
            value={filters.actor ?? ''}
            onChange={(e) => set({ actor: e.target.value || undefined })}
          >
            <option value="">Anyone</option>
            {/* A filter from the URL for someone who has left still applies. */}
            {filters.actor && !members.data?.some((m) => m.userId === filters.actor) && (
              <option value={filters.actor}>A former member</option>
            )}
            {(members.data ?? []).map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.name}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label="From">
        {(control) => (
          <Input
            {...control}
            type="date"
            value={filters.from ?? ''}
            onChange={(e) => set({ from: e.target.value || undefined })}
          />
        )}
      </Field>
      <Field label="To" error={error}>
        {(control) => (
          <Input
            {...control}
            type="date"
            value={filters.to ?? ''}
            onChange={(e) => set({ to: e.target.value || undefined })}
          />
        )}
      </Field>
      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!hasActiveFilters(filters)}
          onClick={() => onChange({})}
        >
          Clear filters
        </Button>
      </div>
    </form>
  );
}

function ResultsSkeleton() {
  return (
    <div role="status" aria-label="Loading the audit log" className="grid gap-3 p-5">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex gap-4">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 flex-1" />
        </div>
      ))}
    </div>
  );
}

function Results({ filters, onClear }: { filters: AuditFilters; onClear: () => void }) {
  const queryClient = useQueryClient();
  const invalidRange = rangeError(filters) !== undefined;
  const log = useAuditLog(filters, !invalidRange);
  const entries = log.data?.pages.flatMap((page) => page.data) ?? [];

  if (invalidRange) {
    return (
      <EmptyState
        icon={ScrollText}
        title="Check the dates"
        description="The end date must be on or after the start date."
        className="m-5"
      />
    );
  }
  if (log.isPending) return <ResultsSkeleton />;
  if (log.isError) {
    if (log.error instanceof ApiError && log.error.status === 401) {
      return (
        <ErrorState
          title="Your session has ended"
          description="Sign in again to see the audit log."
          retryLabel="Sign in again"
          onRetry={() => void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY })}
          className="m-5 border-0"
        />
      );
    }
    if (log.error instanceof ApiError && log.error.status === 403) {
      return (
        <ErrorState
          title="You can’t view the audit log"
          description="Only owners and admins of this organization can view it."
          className="m-5 border-0"
        />
      );
    }
    return (
      <ErrorState
        title="Couldn’t load the audit log"
        description={describeAuthError(log.error)}
        onRetry={() => void log.refetch()}
        retrying={log.isRefetching}
        className="m-5 border-0"
      />
    );
  }
  if (entries.length === 0) {
    return hasActiveFilters(filters) ? (
      <EmptyState
        icon={ScrollText}
        title="No entries match these filters"
        description="Try another category, person or date range."
        className="m-5"
      >
        <Button variant="secondary" size="sm" onClick={onClear}>
          Clear filters
        </Button>
      </EmptyState>
    ) : (
      <EmptyState
        icon={ScrollText}
        title="No activity yet"
        description="Changes to members, invitations, teams, tags, customers and settings will appear here."
        className="m-5"
      />
    );
  }

  return (
    <>
      <Table aria-label="Audit log">
        <TableHeader>
          <TableRow>
            <TableHead className="hidden sm:table-cell">When</TableHead>
            <TableHead className="hidden md:table-cell">Who</TableHead>
            <TableHead>What</TableHead>
            <TableHead className="hidden lg:table-cell">Target</TableHead>
            <TableHead>
              <span className="sr-only">Details</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {entries.map((entry) => (
            <EntryRow key={entry.id} entry={entry} />
          ))}
        </TableBody>
      </Table>
      <div className="flex justify-center border-t border-border p-4">
        {log.hasNextPage ? (
          <Button
            variant="secondary"
            size="sm"
            loading={log.isFetchingNextPage}
            onClick={() => void log.fetchNextPage()}
          >
            Load more
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">That’s everything.</p>
        )}
      </div>
    </>
  );
}

export function AuditLogPage() {
  const { activeOrganization } = useActiveSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = filtersFromSearchParams(searchParams);
  const setFilters = (next: AuditFilters) =>
    setSearchParams(filtersToSearchParams(next), { replace: true });

  return (
    <>
      <PageHeader
        title="Audit log"
        description={`Who changed what in ${activeOrganization.name}.`}
      />
      {hasPermission(activeOrganization.role, 'audit:read') ? (
        <div className="grid gap-4">
          <Card aria-label="Filters">
            <CardContent>
              <FiltersBar filters={filters} onChange={setFilters} />
            </CardContent>
          </Card>
          <p className="text-xs text-muted-foreground">
            People and items are shown by their current names, which may differ from when the action
            happened.
          </p>
          <Card aria-label="Activity" className="overflow-hidden">
            <Results filters={filters} onClear={() => setFilters({})} />
          </Card>
        </div>
      ) : (
        // The API refuses agents too; this just doesn't send a request that can only fail.
        <EmptyState
          icon={ShieldAlert}
          title="You can’t view the audit log"
          description="Only owners and admins of this organization can view it."
        />
      )}
    </>
  );
}
