import type { ReactNode } from 'react';

/**
 * Ported from badge() in index.html, which took a two-letter colour code.
 * The codes are kept so migrated screens can reuse the same status colours
 * the rest of the app already uses:
 *
 *   bg  green   br  red     by  yellow
 *   bb  blue    bp  purple  bgr grey (default)
 */
export type BadgeTone = 'bg' | 'br' | 'by' | 'bb' | 'bp' | 'bgr';

const TONES: Record<BadgeTone, [string, string]> = {
  bg: ['#d1fae5', '#065f46'],
  br: ['#fee2e2', '#991b1b'],
  by: ['#fef3c7', '#92400e'],
  bb: ['#dbeafe', '#1e40af'],
  bp: ['#ede9fe', '#5b21b6'],
  bgr: ['#e5e7eb', '#374151'],
};

/** Common status strings across the ERP, mapped to their legacy colour. */
const STATUS_TONE: Record<string, BadgeTone> = {
  active: 'bg', paid: 'bg', present: 'bg', approved: 'bg', completed: 'bg', open: 'bg',
  pending: 'by', partial: 'by', 'in-progress': 'by', hold: 'by', waitlist: 'by',
  overdue: 'br', absent: 'br', rejected: 'br', cancelled: 'br', failed: 'br', inactive: 'br',
  upcoming: 'bb', scheduled: 'bb', new: 'bb',
  closed: 'bgr', draft: 'bgr',
};

export function toneForStatus(status: string | null | undefined): BadgeTone {
  if (!status) return 'bgr';
  return STATUS_TONE[status.toLowerCase().trim()] ?? 'bgr';
}

export function Badge({
  tone,
  status,
  children,
}: {
  tone?: BadgeTone;
  /** If given, the colour is derived from the status string. */
  status?: string | null;
  children?: ReactNode;
}) {
  const resolved = tone ?? toneForStatus(status);
  const [bg, fg] = TONES[resolved];
  return (
    <span
      style={{
        background: bg,
        color: fg,
        padding: '2px 8px',
        borderRadius: 12,
        fontSize: 11,
        fontWeight: 600,
        display: 'inline-block',
        whiteSpace: 'nowrap',
      }}
    >
      {children ?? status ?? ''}
    </span>
  );
}
