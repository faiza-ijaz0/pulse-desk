import { hasPermission, type Permission, type Role } from '@pulsedesk/shared';
import {
  BarChart3,
  CircleUser,
  Gauge,
  Inbox,
  LayoutDashboard,
  Palette,
  ScrollText,
  Settings,
  Timer,
  Users,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';

/**
 * `preview`  – page exists and renders clearly-labelled sample data.
 * `planned`  – page explains the feature and the phase that delivers it; no fake UI.
 * `available`– fully functional page.
 */
export type NavStatus = 'available' | 'preview' | 'planned';

export type NavItem = {
  label: string;
  to: string;
  icon: LucideIcon;
  status: NavStatus;
  /** Shown on planned pages: what the feature will do. */
  summary: string;
  phase?: string;
  /**
   * Hidden from roles without this permission (sidebar, mobile drawer, command palette). Only
   * a convenience: the API enforces the same permission on every request.
   */
  permission?: Permission;
};

/** Whether a role is offered this item in navigation. */
export function canSeeNavItem(item: NavItem, role: Role): boolean {
  return item.permission === undefined || hasPermission(role, item.permission);
}

export type NavGroup = { label: string; items: NavItem[] };

export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Workspace',
    items: [
      {
        label: 'Dashboard',
        to: '/dashboard',
        icon: LayoutDashboard,
        status: 'available',
        summary: 'Queue health, SLA risk and team workload at a glance.',
      },
      {
        label: 'Tickets',
        to: '/tickets',
        icon: Inbox,
        status: 'available',
        summary: 'The ticket inbox: filter by status, priority, assignee, team and tag.',
      },
      {
        label: 'Customers',
        to: '/customers',
        icon: Users,
        status: 'available',
        summary:
          'Every customer’s contact details and ticket history, searchable by name or email.',
      },
    ],
  },
  {
    label: 'Team',
    items: [
      {
        label: 'Agents & teams',
        to: '/team',
        icon: UsersRound,
        status: 'available',
        summary: 'Organization members and their roles, and the teams tickets are assigned to.',
      },
      {
        label: 'Analytics',
        to: '/analytics',
        icon: BarChart3,
        status: 'available',
        summary:
          'Response and resolution times, SLA compliance and agent throughput over any period.',
      },
    ],
  },
  {
    label: 'Configure',
    items: [
      {
        label: 'SLA policies',
        to: '/sla',
        icon: Timer,
        status: 'available',
        summary:
          'First-response and resolution targets per priority, with automatic breach detection.',
      },
      {
        label: 'Settings',
        to: '/settings',
        icon: Settings,
        status: 'available',
        summary: 'Organization profile and the tags used on tickets.',
      },
      {
        label: 'Audit log',
        to: '/audit-log',
        icon: ScrollText,
        status: 'available',
        summary:
          'Who changed what in this organization: members, invitations, teams, tags and settings.',
        permission: 'audit:read',
      },
      {
        label: 'Design system',
        to: '/design-system',
        icon: Palette,
        status: 'available',
        summary: 'Tokens, components and interaction states used across PulseDesk.',
      },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);

/**
 * The signed-in user's own account. Not in the sidebar, which is about the organization:
 * it is reached from the account menu and the command palette.
 */
export const ACCOUNT_NAV_ITEM: NavItem = {
  label: 'Account',
  to: '/account',
  icon: CircleUser,
  status: 'available',
  summary: 'Your profile, password and the devices signed in to your account.',
};

export function findNavItem(pathname: string): NavItem | undefined {
  return [...NAV_ITEMS, ACCOUNT_NAV_ITEM].find(
    (item) => pathname === item.to || pathname.startsWith(`${item.to}/`),
  );
}

export const BRAND_ICON: LucideIcon = Gauge;
