import {
  AUDIT_ACTIONS_BY_CATEGORY,
  auditActionSchema,
  auditCategorySchema,
  categoryOfAction,
  type AuditAction,
  type AuditCategory,
} from '@pulsedesk/shared';
import { z } from 'zod';

// Audit-log filters live in the URL (shareable, survive reload, back/forward work). Values that
// don't parse are dropped rather than sent, and the API validates everything again.

export type AuditFilters = {
  category?: AuditCategory;
  action?: AuditAction;
  actor?: string;
  /** Local calendar days, YYYY-MM-DD; `to` is inclusive. */
  from?: string;
  to?: string;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const uuid = z.uuid();

function validDay(value: string | null): string | undefined {
  if (!value || !DAY.test(value)) return undefined;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  // Reject days that don't exist (2026-02-30 would roll over to March).
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? value
    : undefined;
}

export function filtersFromSearchParams(params: URLSearchParams): AuditFilters {
  const category = auditCategorySchema.safeParse(params.get('category'));
  const action = auditActionSchema.safeParse(params.get('action'));
  const actor = uuid.safeParse(params.get('actor'));
  const filters: AuditFilters = {};
  if (category.success) filters.category = category.data;
  // An action outside the chosen category is dropped (the API would refuse the pair).
  if (action.success && (!filters.category || categoryOfAction(action.data) === filters.category)) {
    filters.action = action.data;
  }
  if (actor.success) filters.actor = actor.data;
  const from = validDay(params.get('from'));
  const to = validDay(params.get('to'));
  if (from) filters.from = from;
  if (to) filters.to = to;
  return filters;
}

export function filtersToSearchParams(filters: AuditFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of ['category', 'action', 'actor', 'from', 'to'] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  return params;
}

export function hasActiveFilters(filters: AuditFilters): boolean {
  return Object.values(filters).some(Boolean);
}

/** A day range that ends before it starts can't be sent. */
export function rangeError(filters: AuditFilters): string | undefined {
  return filters.from && filters.to && filters.to < filters.from
    ? 'The end date must be on or after the start date'
    : undefined;
}

/** Start of a local day as an instant (the API takes instants with an offset). */
function startOfLocalDay(day: string, addDays = 0): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(year, month - 1, date + addDays).toISOString();
}

/** The API query for these filters: `to` becomes the start of the following day (exclusive). */
export function apiQuery(filters: AuditFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.category) params.set('category', filters.category);
  if (filters.action) params.set('action', filters.action);
  if (filters.actor) params.set('actorUserId', filters.actor);
  if (filters.from) params.set('from', startOfLocalDay(filters.from));
  if (filters.to) params.set('to', startOfLocalDay(filters.to, 1));
  return params;
}

/** The actions offered for a category (all of them when none is chosen). */
export function actionsFor(category: AuditCategory | undefined): AuditAction[] {
  return category
    ? [...AUDIT_ACTIONS_BY_CATEGORY[category]]
    : Object.values(AUDIT_ACTIONS_BY_CATEGORY).flat();
}
