import { Button } from './Button';

export interface PaginationProps {
  label: string;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  testId?: string;
}

/** Pairs with usePagination(). Deliberately offset-based, like the API. */
export function Pagination({
  label,
  canPrev,
  canNext,
  onPrev,
  onNext,
  testId,
}: PaginationProps) {
  return (
    <div className="pagination">
      <Button size="sm" disabled={!canPrev} onClick={onPrev}>
        Previous
      </Button>
      <Button size="sm" disabled={!canNext} onClick={onNext}>
        Next
      </Button>
      <span className="muted" data-testid={testId}>
        {label}
      </span>
    </div>
  );
}
