import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Button,
  Card,
  DataTable,
  Input,
  PageHeader,
  Pagination,
  Toolbar,
  type Column,
} from '@shared/ui';
import { usePagination } from '@shared/hooks';
import { dash, dateTime, truncate } from '@shared/lib';
import { fetchAuditLogs, type AuditFilters, type AuditRow } from '../api/auditApi';

const EMPTY: AuditFilters = {
  user_id: '',
  resource: '',
  action: '',
  start: '',
  end: '',
};

const columns: Column<AuditRow>[] = [
  { key: 'when', header: 'When', nowrap: true, cell: (r) => dateTime(r.created_at) },
  { key: 'user', header: 'User', cell: (r) => dash(r.user_email ?? r.user_id) },
  { key: 'role', header: 'Role', cell: (r) => dash(r.user_role) },
  { key: 'action', header: 'Action', cell: (r) => r.action },
  { key: 'resource', header: 'Resource', cell: (r) => dash(r.resource) },
  { key: 'resource_id', header: 'ID', cell: (r) => dash(r.resource_id) },
  { key: 'ip', header: 'IP', nowrap: true, cell: (r) => dash(r.ip) },
  {
    key: 'details',
    header: 'Details',
    style: { maxWidth: 320, wordBreak: 'break-word' },
    cell: (r) => (r.details ? <span title={r.details}>{truncate(r.details, 90)}</span> : ''),
  },
];

export default function AuditLogPage() {
  // `draft` is what's in the inputs; `applied` is what's been submitted.
  // Splitting them means typing doesn't fire a request per keystroke, which
  // matches the legacy screen's explicit Filter button.
  const [draft, setDraft] = useState<AuditFilters>(EMPTY);
  const [applied, setApplied] = useState<AuditFilters>(EMPTY);
  const page = usePagination(50);

  const query = useQuery({
    queryKey: ['audit', applied, page.offset, page.pageSize],
    queryFn: () =>
      fetchAuditLogs({ ...applied, limit: page.pageSize, offset: page.offset }),
    placeholderData: keepPreviousData,
  });

  const total = query.data?.total;
  useEffect(() => {
    if (total !== undefined) page.setTotal(total);
  }, [total, page]);

  function set(key: keyof AuditFilters, value: string) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  function applyFilters() {
    // Resetting the offset matters: filtering to 3 results while sitting on
    // page 4 would otherwise show an empty table.
    page.reset();
    setApplied(draft);
  }

  function reset() {
    setDraft(EMPTY);
    setApplied(EMPTY);
    page.reset();
  }

  return (
    <div>
      <PageHeader
        title="Audit Log"
        subtitle="Every write the API has recorded, newest first."
      />

      <Toolbar>
        <Input
          label="User ID"
          value={draft.user_id ?? ''}
          onChange={(e) => set('user_id', e.target.value)}
        />
        <Input
          label="Resource"
          value={draft.resource ?? ''}
          onChange={(e) => set('resource', e.target.value)}
        />
        <Input
          label="Action"
          value={draft.action ?? ''}
          onChange={(e) => set('action', e.target.value)}
        />
        <Input
          label="From"
          type="date"
          value={draft.start ?? ''}
          onChange={(e) => set('start', e.target.value)}
        />
        <Input
          label="To"
          type="date"
          value={draft.end ?? ''}
          onChange={(e) => set('end', e.target.value)}
        />
        <Button variant="primary" onClick={applyFilters}>
          Filter
        </Button>
        <Button onClick={reset}>Reset</Button>
      </Toolbar>

      <Card padded={false}>
        <DataTable
          testId="audit-table"
          columns={columns}
          rows={query.data?.rows ?? []}
          rowKey={(r) => r.id}
          isLoading={query.isLoading}
          isFetching={query.isFetching}
          error={query.error as Error | null}
          emptyMessage="No entries match these filters."
        />
      </Card>

      <Pagination
        label={page.label}
        canPrev={page.canPrev}
        canNext={page.canNext}
        onPrev={page.prev}
        onNext={page.next}
        testId="audit-count"
      />
    </div>
  );
}
