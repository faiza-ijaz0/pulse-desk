import { continueInDbContext, type DbContext } from '@pulsedesk/db';
import type { NextFunction } from 'express';

/**
 * Hands the request on to the rest of the Express chain inside a database context
 * (Phase 3, M2.4; docs/architecture/data-model.md, "Database context").
 *
 * `next()` runs synchronously inside AsyncLocalStorage's `run`, so everything it starts
 * (every later middleware, the route handler, its promises, Express's `next(error)` and the
 * error handlers) inherits the context and keeps it until that work ends: the scope is the
 * rest of the chain, not just this call. When `next` returns, this request's continuation
 * is set up and the caller's scope is back as it was, so the context can't reach another
 * request. A context that can't be entered here (a forged object, a disallowed transition)
 * becomes `next(error)`, and the chain never runs in it.
 */
export function continueIn(context: DbContext, next: NextFunction): void {
  const state = { entered: false };
  try {
    continueInDbContext(context, () => {
      state.entered = true;
      next();
    });
  } catch (error) {
    // Only a refusal before entry is ours to report; anything after came from downstream,
    // which Express already routed, and must not call next a second time.
    if (state.entered) throw error;
    next(error);
  }
}
