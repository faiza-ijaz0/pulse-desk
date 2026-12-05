import { Spinner } from '@/components/ui/spinner';

/**
 * The quiet placeholder while the app works out who is signed in. It stays invisible for the
 * first 400ms (CSS only, nothing waits on it), so a fast answer never flashes a loader. It is a
 * polite live region for screen readers either way.
 */
export function StartupLoader() {
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center px-4">
      <div
        role="status"
        className="flex animate-delayed-in items-center gap-2 text-sm text-muted-foreground"
      >
        <Spinner className="size-3.5" />
        <span>Getting things ready…</span>
      </div>
    </main>
  );
}
