import { Tooltip } from '@/components/ui/tooltip';
import { useApiHealth } from '@/lib/api-health';
import { isTransientApiError } from '@/lib/retry';
import { cn } from '@/lib/utils';

type Problem = 'reconnecting' | 'offline';

const LABELS: Record<Problem, string> = {
  reconnecting: 'Reconnecting…',
  offline: 'Can’t reach PulseDesk',
};

const DOT: Record<Problem, string> = {
  reconnecting: 'bg-warning animate-shimmer',
  offline: 'bg-danger',
};

/**
 * Connection indicator backed by a real request to GET /health. It stays out of the way while
 * everything works and only appears when PulseDesk can't be reached, or is being retried.
 */
export function ApiStatus({ collapsed = false }: { collapsed?: boolean }) {
  const health = useApiHealth();
  // A failed check is retried with backoff before it counts as an outage.
  const problem: Problem | null =
    health.isFetching && health.failureCount > 0
      ? 'reconnecting'
      : health.isError
        ? 'offline'
        : null;
  if (problem === null) return null;

  const detail =
    problem === 'reconnecting'
      ? 'PulseDesk may be starting up. This can take up to a minute.'
      : import.meta.env.DEV
        ? 'Start it with pnpm dev:api'
        : isTransientApiError(health.error)
          ? 'Check your connection. PulseDesk will keep trying to reconnect.'
          : 'PulseDesk is unavailable right now. Please try again later.';

  return (
    <Tooltip content={`${LABELS[problem]} — ${detail}`} side="right">
      <div
        role="status"
        aria-live="polite"
        className={cn(
          'flex items-center gap-2 rounded-md text-xs text-muted-foreground',
          collapsed ? 'size-9 justify-center' : 'h-8 px-2',
        )}
      >
        <span className="relative flex size-2 shrink-0">
          <span className={cn('relative inline-flex size-2 rounded-full', DOT[problem])} />
        </span>
        <span className={cn(collapsed && 'sr-only')}>{LABELS[problem]}</span>
        <span className="sr-only">. {detail}</span>
      </div>
    </Tooltip>
  );
}
