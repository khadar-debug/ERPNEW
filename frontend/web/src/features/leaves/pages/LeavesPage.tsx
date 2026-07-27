import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  DataTable,
  PageHeader,
  Toolbar,
  type Column,
} from '@shared/ui';
import { getCurrentUser } from '@shared/api';
import { date, dash, dateTime } from '@shared/lib';
import { leaveDays, type Leave, type LeaveStatus } from '../api/leavesApi';
import { useApproveLeave, useLeaves } from '../hooks/useLeaves';
import { ApplyLeaveModal } from '../components/ApplyLeaveModal';
import { RejectLeaveModal } from '../components/RejectLeaveModal';

/** Roles the server grants `approve_leave` to by default (routes/leaves.js). */
const APPROVER_ROLES = ['admin', 'coordinator', 'center_manager', 'regional_manager'];
/** Only these two can file a leave against themselves. */
const APPLICANT_ROLES = ['trainer', 'student'];

const TABS: { id: LeaveStatus; label: string }[] = [
  { id: 'pending', label: 'Pending' },
  { id: 'approved', label: 'Approved' },
  { id: 'rejected', label: 'Rejected' },
];

export default function LeavesPage() {
  const user = getCurrentUser();
  const role = user?.role ?? '';
  const canApprove = APPROVER_ROLES.includes(role);
  const canApply = APPLICANT_ROLES.includes(role);

  const [tab, setTab] = useState<LeaveStatus>(canApprove ? 'pending' : 'pending');
  const [applyOpen, setApplyOpen] = useState(false);
  const [rejecting, setRejecting] = useState<Leave | null>(null);

  // The server scopes this by role: applicants get only their own rows, so the
  // same query serves both views without a second endpoint.
  const query = useLeaves(tab);
  const approve = useApproveLeave();

  const dateRange = (l: Leave) =>
    l.start_date === l.end_date
      ? date(l.start_date)
      : `${date(l.start_date)} → ${date(l.end_date)}`;

  const base: Column<Leave>[] = [
    {
      key: 'applicant',
      header: 'Person',
      cell: (l) => (
        <div>
          <div style={{ fontWeight: 500 }}>{dash(l.applicant_name)}</div>
          <div className="muted" style={{ fontSize: 11 }}>
            {l.applicant_type}
          </div>
        </div>
      ),
    },
    { key: 'dates', header: 'Dates', nowrap: true, cell: dateRange },
    {
      key: 'days',
      header: 'Days',
      nowrap: true,
      cell: (l) => `${leaveDays(l)}`,
    },
    { key: 'type', header: 'Type', cell: (l) => l.leave_type },
    {
      key: 'reason',
      header: 'Reason',
      style: { maxWidth: 280, wordBreak: 'break-word' },
      cell: (l) => dash(l.reason),
    },
  ];

  const columns: Column<Leave>[] = [...base];

  if (tab === 'rejected') {
    columns.push({
      key: 'rejection_reason',
      header: 'Rejection reason',
      style: { maxWidth: 240, wordBreak: 'break-word' },
      cell: (l) => (
        <span className="error-text">{dash(l.rejection_reason)}</span>
      ),
    });
  }

  columns.push({
    key: 'applied_at',
    header: 'Applied',
    nowrap: true,
    cell: (l) => dateTime(l.applied_at),
  });

  if (tab === 'pending' && canApprove) {
    columns.push({
      key: 'actions',
      header: '',
      nowrap: true,
      cell: (l) => (
        <div style={{ display: 'flex', gap: 6 }}>
          <Button
            size="sm"
            variant="primary"
            loading={approve.isPending && approve.variables?.id === l.id}
            onClick={() => approve.mutate({ id: l.id })}
          >
            Approve
          </Button>
          <Button size="sm" variant="danger" onClick={() => setRejecting(l)}>
            Reject
          </Button>
        </div>
      ),
    });
  }

  if (tab !== 'pending' && !canApprove) {
    // Applicants care about the outcome, not who signed it off.
    columns.splice(0, 1);
  }

  return (
    <div>
      <PageHeader
        title="Leaves"
        subtitle={
          canApprove
            ? 'Leave requests from trainers and students.'
            : 'Your leave applications.'
        }
        actions={
          canApply && (
            <Button variant="primary" onClick={() => setApplyOpen(true)}>
              Apply for leave
            </Button>
          )
        }
      />

      <Toolbar>
        <div className="tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={`tab ${tab === t.id ? 'is-active' : ''}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </Toolbar>

      <Card padded={false}>
        <DataTable
          testId="leaves-table"
          columns={columns}
          rows={query.data ?? []}
          rowKey={(l) => l.id}
          isLoading={query.isLoading}
          isFetching={query.isFetching}
          error={query.error as Error | null}
          emptyMessage={
            tab === 'pending'
              ? 'Nothing waiting for approval.'
              : `No ${tab} leaves.`
          }
        />
      </Card>

      <ApplyLeaveModal open={applyOpen} onClose={() => setApplyOpen(false)} />
      <RejectLeaveModal leave={rejecting} onClose={() => setRejecting(null)} />
    </div>
  );
}

/** Re-exported for the status chips used elsewhere in this feature. */
export function LeaveStatusBadge({ status }: { status: LeaveStatus }) {
  return <Badge status={status} />;
}
