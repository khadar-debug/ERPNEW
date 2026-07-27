import { useState } from 'react';
import { Button, Input, Modal, Select, Textarea } from '@shared/ui';
import { useApplyLeave } from '../hooks/useLeaves';
import type { LeaveType } from '../api/leavesApi';

interface Errors {
  start_date?: string;
  end_date?: string;
  reason?: string;
}

/**
 * Validation mirrors the legacy form: all fields required, end >= start.
 * The legacy version raised one error toast for any blank field; per-field
 * messages are clearer and don't change what the server accepts.
 */
export function ApplyLeaveModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [leaveType, setLeaveType] = useState<LeaveType>('short');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Errors>({});

  const apply = useApplyLeave();

  function reset() {
    setLeaveType('short');
    setStartDate('');
    setEndDate('');
    setReason('');
    setErrors({});
  }

  function validate(): boolean {
    const next: Errors = {};
    if (!startDate) next.start_date = 'Pick a start date.';
    if (!endDate) next.end_date = 'Pick an end date.';
    if (startDate && endDate && endDate < startDate) {
      next.end_date = 'End date cannot be before the start date.';
    }
    if (!reason.trim()) next.reason = 'Give a reason for the leave.';
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  function submit() {
    if (!validate()) return;
    apply.mutate(
      {
        leave_type: leaveType,
        start_date: startDate,
        end_date: endDate,
        reason: reason.trim(),
      },
      {
        onSuccess: () => {
          reset();
          onClose();
        },
      },
    );
  }

  const days =
    startDate && endDate && endDate >= startDate
      ? Math.round(
          (new Date(endDate + 'T00:00:00').getTime() -
            new Date(startDate + 'T00:00:00').getTime()) /
            86_400_000,
        ) + 1
      : null;

  return (
    <Modal
      open={open}
      title="Apply for leave"
      onClose={() => {
        reset();
        onClose();
      }}
      footer={
        <>
          <Button
            onClick={() => {
              reset();
              onClose();
            }}
            disabled={apply.isPending}
          >
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={apply.isPending}>
            Submit
          </Button>
        </>
      }
    >
      <div style={{ display: 'grid', gap: 12 }}>
        <Select
          label="Leave type"
          value={leaveType}
          onChange={(e) => setLeaveType(e.target.value as LeaveType)}
          options={[
            { value: 'short', label: 'Short leave' },
            { value: 'long', label: 'Long leave' },
          ]}
        />

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Input
            label="From"
            type="date"
            value={startDate}
            error={errors.start_date}
            onChange={(e) => setStartDate(e.target.value)}
          />
          <Input
            label="To"
            type="date"
            value={endDate}
            error={errors.end_date}
            hint={days ? `${days} day${days === 1 ? '' : 's'}` : undefined}
            onChange={(e) => setEndDate(e.target.value)}
          />
        </div>

        <Textarea
          label="Reason"
          rows={3}
          value={reason}
          error={errors.reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why do you need this leave?"
        />
      </div>
    </Modal>
  );
}
