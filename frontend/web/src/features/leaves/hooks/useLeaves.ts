import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useToast } from '@shared/ui';
import {
  applyLeave,
  approveLeave,
  fetchLeaves,
  rejectLeave,
  type ApplyLeaveInput,
  type LeaveStatus,
} from '../api/leavesApi';

const KEY = ['leaves'] as const;

export function useLeaves(status?: LeaveStatus) {
  return useQuery({
    queryKey: [...KEY, status ?? 'all'],
    queryFn: () => fetchLeaves(status),
  });
}

/**
 * All three mutations invalidate the whole 'leaves' key rather than a single
 * status. Approving moves a row from Pending to Approved, so refetching only
 * the tab you're looking at would leave the other tab stale — which is exactly
 * the kind of thing that makes people distrust a new screen.
 */
function useLeaveMutation<TArgs>(
  fn: (args: TArgs) => Promise<unknown>,
  successMessage: string,
) {
  const qc = useQueryClient();
  const toast = useToast();

  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      toast.success(successMessage);
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (err: Error) => toast.error(err.message),
  });
}

export function useApplyLeave() {
  return useLeaveMutation<ApplyLeaveInput>(
    (input) => applyLeave(input),
    'Leave application submitted.',
  );
}

export function useApproveLeave() {
  return useLeaveMutation<{ id: number; substituteTrainerId?: number }>(
    ({ id, substituteTrainerId }) => approveLeave(id, substituteTrainerId),
    'Leave approved.',
  );
}

export function useRejectLeave() {
  return useLeaveMutation<{ id: number; reason?: string }>(
    ({ id, reason }) => rejectLeave(id, reason),
    'Leave rejected.',
  );
}
