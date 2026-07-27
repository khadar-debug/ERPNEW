import { useState } from 'react';
import { Button, Modal, Textarea } from '@shared/ui';
import { useRejectLeave } from '../hooks/useLeaves';
import type { Leave } from '../api/leavesApi';

/**
 * The legacy app HAD this modal in its markup but never wired it up — the
 * reject button called the API directly, so every rejection was stored as
 * 'Rejected by coordinator'. The applicant got a notification that explained
 * nothing.
 *
 * The reason stays optional, so nothing is blocked if a coordinator is in a
 * hurry; leaving it blank reproduces the old default exactly.
 */
export function RejectLeaveModal({
  leave,
  onClose,
}: {
  leave: Leave | null;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const reject = useRejectLeave();

  function submit() {
    if (!leave) return;
    reject.mutate(
      { id: leave.id, reason },
      {
        onSuccess: () => {
          setReason('');
          onClose();
        },
      },
    );
  }

  return (
    <Modal
      open={leave !== null}
      title="Reject leave request"
      onClose={() => {
        setReason('');
        onClose();
      }}
      width={460}
      footer={
        <>
          <Button
            onClick={() => {
              setReason('');
              onClose();
            }}
            disabled={reject.isPending}
          >
            Cancel
          </Button>
          <Button variant="danger" onClick={submit} loading={reject.isPending}>
            Reject
          </Button>
        </>
      }
    >
      {leave && (
        <>
          <p style={{ marginBottom: 12 }}>
            Rejecting {leave.applicant_name || 'this applicant'}&rsquo;s leave from{' '}
            <strong>{leave.start_date}</strong> to <strong>{leave.end_date}</strong>.
            They will be notified.
          </p>
          <Textarea
            label="Reason (optional)"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Shared with the applicant"
            hint="Leave blank to record the default, 'Rejected by coordinator'."
          />
        </>
      )}
    </Modal>
  );
}
