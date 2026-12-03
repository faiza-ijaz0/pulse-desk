import {
  deleteOrganizationRequestSchema,
  hasPermission,
  transferOwnershipRequestSchema,
  type Member,
} from '@pulsedesk/shared';
import { Crown, LogOut, Trash2 } from 'lucide-react';
import { useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogTrigger,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Alert } from '@/components/ui/misc';
import { NativeSelect } from '@/components/ui/select';
import {
  PasswordInput,
  describeAuthError,
  focusFirstInvalid,
  issuesByField,
} from '@/features/auth/form-helpers';
import { ROLE_LABELS } from '@/features/auth/role-label';
import { useActiveSession, type ActiveSession } from '@/features/auth/session';
import { useMemberOptions } from '@/features/tickets/api';
import { ApiError, fieldErrorsByName } from '@/lib/api-client';
import { useDeleteOrganization, useLeaveOrganization, useTransferOwnership } from './api';

type FieldErrors = Record<string, string | undefined>;

/** Field errors from the API for this form's fields, or undefined for any other failure. */
function serverFieldErrors(error: unknown, fields: string[]): FieldErrors | undefined {
  if (!(error instanceof ApiError) || error.fieldErrors.length === 0) return undefined;
  const byName = fieldErrorsByName(error);
  return fields.some((field) => byName[field]) ? byName : undefined;
}

/** One action in the card: what it does on the left, its button on the right. */
function LifecycleRow({
  title,
  description,
  action,
}: {
  title: string;
  description: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="shrink-0">{action}</div>
    </div>
  );
}

// ───────────────────────── Leave ─────────────────────────

/**
 * Whether the active organization is the only one the user belongs to, so leaving or
 * deleting it leaves them with none. `organizations` lists every membership, the active one
 * included.
 */
function isOnlyOrganization(session: ActiveSession): boolean {
  return session.organizations.every((o) => o.id === session.activeOrganization.id);
}

/**
 * The one warning both Leave and Delete show when the active organization is the user's only
 * one, so the two dialogs always say the same thing.
 */
function OnlyOrganizationWarning({ action }: { action: 'leaving' | 'deleting' }) {
  return (
    <Alert tone="warning" title="This is your only organization">
      After {action} it you won’t have an active organization. You can still sign in and open
      Account settings, but you’ll need an invitation to work in an organization again.
    </Alert>
  );
}

function LeaveRow({ session }: { session: ActiveSession }) {
  const leave = useLeaveOrganization();
  const [confirming, setConfirming] = useState(false);
  const name = session.activeOrganization.name;

  return (
    <LifecycleRow
      title="Leave organization"
      description="You’ll lose access to its tickets and customers. You can only come back with a new invitation."
      action={
        <ConfirmDialog
          // The opening button is the dialog's trigger, so focus returns to it on close.
          trigger={
            <Button variant="secondary" size="sm" onClick={() => leave.reset()}>
              <LogOut aria-hidden="true" />
              Leave organization
            </Button>
          }
          open={confirming}
          onOpenChange={setConfirming}
          title={`Leave ${name}?`}
          description="Tickets assigned to you will be unassigned and the invitations you sent will be withdrawn. Your account and your other organizations aren’t affected."
          notice={isOnlyOrganization(session) && <OnlyOrganizationWarning action="leaving" />}
          confirmLabel="Leave organization"
          pending={leave.isPending}
          error={leave.isError ? describeAuthError(leave.error) : undefined}
          onConfirm={() =>
            leave.mutate(undefined, {
              // On success the session loses this organization and the page is replaced by
              // "Choose an organization" (useLeaveOrganization navigates).
              onSuccess: () => setConfirming(false),
            })
          }
        />
      }
    />
  );
}

// ───────────────────────── Transfer ownership ─────────────────────────

function TransferDialog({
  open,
  onOpenChange,
  candidates,
  onTransferred,
  trigger,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: Member[];
  onTransferred: (member: Member) => void;
  /** The opening button; Radix returns focus to it when the dialog closes. */
  trigger: ReactNode;
}) {
  const transfer = useTransferOwnership();
  const formRef = useRef<HTMLFormElement>(null);
  const [userId, setUserId] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});

  function close(next: boolean) {
    if (transfer.isPending) return;
    if (!next) {
      // Never keep a typed password around once the dialog is closed.
      setCurrentPassword('');
      setUserId('');
      setErrors({});
      transfer.reset();
    }
    onOpenChange(next);
  }

  function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (transfer.isPending) return;
    const parsed = transferOwnershipRequestSchema.safeParse({ userId, currentPassword });
    if (!parsed.success) {
      setErrors(issuesByField(parsed.error));
      requestAnimationFrame(() => focusFirstInvalid(formRef.current));
      return;
    }
    setErrors({});
    transfer.mutate(parsed.data, {
      onSuccess: () => {
        const member = candidates.find((candidate) => candidate.userId === parsed.data.userId);
        close(false);
        if (member) onTransferred(member);
      },
      onError: (error) => {
        const byField = serverFieldErrors(error, ['userId', 'currentPassword']);
        if (byField) {
          setErrors(byField);
          if (byField.currentPassword) setCurrentPassword('');
          requestAnimationFrame(() => focusFirstInvalid(formRef.current));
        }
      },
    });
  }

  const otherFailure =
    transfer.isError && !serverFieldErrors(transfer.error, ['userId', 'currentPassword']);

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Transfer ownership</DialogTitle>
          <DialogDescription>
            The member you choose becomes the owner and you become an admin. Only an owner can make
            you an owner again.
          </DialogDescription>
        </DialogHeader>
        <form
          ref={formRef}
          aria-label="Transfer ownership"
          noValidate
          onSubmit={onSubmit}
          className="grid gap-4"
        >
          <Field label="New owner" error={errors.userId} required>
            {(control) => (
              <NativeSelect
                {...control}
                value={userId}
                onChange={(e) => {
                  setUserId(e.target.value);
                  setErrors((current) => ({ ...current, userId: undefined }));
                }}
                disabled={transfer.isPending}
              >
                <option value="">Choose a member</option>
                {candidates.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.name} ({ROLE_LABELS[member.role]}) · {member.email}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Field label="Your current password" error={errors.currentPassword} required>
            {(control) => (
              <PasswordInput
                {...control}
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  setErrors((current) => ({ ...current, currentPassword: undefined }));
                }}
                disabled={transfer.isPending}
              />
            )}
          </Field>
          {otherFailure && (
            <Alert tone="danger" title="Couldn’t transfer ownership">
              {describeAuthError(transfer.error)}
            </Alert>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={transfer.isPending}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button type="submit" loading={transfer.isPending}>
              Transfer ownership
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TransferRow({
  session,
  onTransferred,
}: {
  session: ActiveSession;
  onTransferred: (m: Member) => void;
}) {
  const members = useMemberOptions();
  const [open, setOpen] = useState(false);
  // Ownership can go to any admin or agent of this organization (not to an owner, not to you).
  const candidates = (members.data ?? []).filter(
    (member) => member.role !== 'OWNER' && member.userId !== session.user.id,
  );
  const none = members.isSuccess && candidates.length === 0;

  return (
    <LifecycleRow
      title="Transfer ownership"
      description={
        none
          ? 'Ownership can only go to an admin or agent of this organization. Invite someone first.'
          : 'Make another member the owner. You’ll become an admin.'
      }
      action={
        <TransferDialog
          open={open}
          onOpenChange={setOpen}
          candidates={candidates}
          onTransferred={onTransferred}
          trigger={
            <Button variant="secondary" size="sm" disabled={!members.isSuccess || none}>
              <Crown aria-hidden="true" />
              Transfer ownership
            </Button>
          }
        />
      }
    />
  );
}

// ───────────────────────── Delete ─────────────────────────

function DeleteDialog({
  open,
  onOpenChange,
  organizationName,
  onlyOrganization,
  trigger,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationName: string;
  /** Whether this is the only organization the user belongs to (they'd be left with none). */
  onlyOrganization: boolean;
  /** The opening button; Radix returns focus to it when the dialog closes. */
  trigger: ReactNode;
}) {
  const remove = useDeleteOrganization();
  const formRef = useRef<HTMLFormElement>(null);
  const [confirmationName, setConfirmationName] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  // A hint only: the API compares the name itself, under the deletion lock.
  const nameMatches = confirmationName.trim() === organizationName;

  function close(next: boolean) {
    if (remove.isPending) return;
    if (!next) {
      setConfirmationName('');
      setCurrentPassword('');
      setErrors({});
      remove.reset();
    }
    onOpenChange(next);
  }

  function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (remove.isPending || !nameMatches) return;
    const parsed = deleteOrganizationRequestSchema.safeParse({ confirmationName, currentPassword });
    if (!parsed.success) {
      setErrors(issuesByField(parsed.error));
      requestAnimationFrame(() => focusFirstInvalid(formRef.current));
      return;
    }
    setErrors({});
    remove.mutate(parsed.data, {
      onSuccess: () => onOpenChange(false),
      onError: (error) => {
        const byField = serverFieldErrors(error, ['confirmationName', 'currentPassword']);
        if (byField) {
          setErrors(byField);
          if (byField.currentPassword) setCurrentPassword('');
          requestAnimationFrame(() => focusFirstInvalid(formRef.current));
        }
      },
    });
  }

  const otherFailure =
    remove.isError && !serverFieldErrors(remove.error, ['confirmationName', 'currentPassword']);

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {organizationName}?</DialogTitle>
          <DialogDescription>
            This permanently deletes the organization and everything in it: tickets and their
            messages, customers, teams, tags, SLA policies, invitations, member access and its audit
            history. Members keep their accounts and other organizations. This can’t be undone.
          </DialogDescription>
        </DialogHeader>
        <form
          ref={formRef}
          aria-label="Delete organization"
          noValidate
          onSubmit={onSubmit}
          className="grid gap-4"
        >
          {onlyOrganization && <OnlyOrganizationWarning action="deleting" />}
          <Field
            label={
              <>
                Type <span className="font-semibold">{organizationName}</span> to confirm
              </>
            }
            error={errors.confirmationName}
            required
          >
            {(control) => (
              <Input
                {...control}
                autoComplete="off"
                spellCheck={false}
                value={confirmationName}
                onChange={(e) => {
                  setConfirmationName(e.target.value);
                  setErrors((current) => ({ ...current, confirmationName: undefined }));
                }}
                disabled={remove.isPending}
              />
            )}
          </Field>
          <Field label="Your current password" error={errors.currentPassword} required>
            {(control) => (
              <PasswordInput
                {...control}
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  setErrors((current) => ({ ...current, currentPassword: undefined }));
                }}
                disabled={remove.isPending}
              />
            )}
          </Field>
          {otherFailure && (
            <Alert tone="danger" title="Couldn’t delete the organization">
              {describeAuthError(remove.error)}
            </Alert>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={remove.isPending}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="danger"
              loading={remove.isPending}
              disabled={!nameMatches}
            >
              Delete organization
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteRow({ session }: { session: ActiveSession }) {
  const [open, setOpen] = useState(false);
  return (
    <LifecycleRow
      title="Delete organization"
      description="Permanently delete this organization and all of its data."
      action={
        <DeleteDialog
          open={open}
          onOpenChange={setOpen}
          organizationName={session.activeOrganization.name}
          onlyOrganization={isOnlyOrganization(session)}
          trigger={
            <Button variant="danger" size="sm">
              <Trash2 aria-hidden="true" />
              Delete organization
            </Button>
          }
        />
      }
    />
  );
}

// ───────────────────────── Card ─────────────────────────

/**
 * Leaving (any member), transferring ownership and deleting (owners). The API enforces every
 * rule; the role here only decides which actions are offered.
 */
export function OrganizationLifecycleCard() {
  const session = useActiveSession();
  const role = session.activeOrganization.role;
  const [transferred, setTransferred] = useState<Member>();

  return (
    <Card aria-labelledby="lifecycle-title">
      <CardHeader>
        <div>
          <CardTitle id="lifecycle-title">Danger zone</CardTitle>
          <CardDescription>Changes to your access and to the organization itself.</CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        {/* Not a grid row: an empty live region must stay in the page without adding a gap. */}
        <div role="status" aria-live="polite">
          {transferred && (
            <Alert tone="success" title="Ownership transferred" className="mb-4">
              {transferred.name} is now the owner. You’re an admin.
            </Alert>
          )}
        </div>
        <div className="divide-y divide-border">
          <LeaveRow session={session} />
          {hasPermission(role, 'organization:transfer-ownership') && (
            <TransferRow session={session} onTransferred={setTransferred} />
          )}
          {hasPermission(role, 'organization:delete') && <DeleteRow session={session} />}
        </div>
      </CardContent>
    </Card>
  );
}
