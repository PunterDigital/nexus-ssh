import React from 'react';
import { createPortal } from 'react-dom';
import { useUIStore, type NotificationItem } from '../../stores/ui-store';

// ============================================================
// ToastHost — renders the ui-store notifications (addNotification) as toasts
// ============================================================

const TYPE_COLOUR: Record<NotificationItem['type'], string> = {
  info: 'var(--color-accent)',
  success: 'var(--color-success)',
  warning: 'var(--color-warning)',
  error: 'var(--color-danger)',
};

/**
 * The sync before the last lock failed (#7447). Unlike a toast it stays until dismissed: the user
 * has usually walked away. The lock screen doesn't say which server it was.
 */
const LockSyncNotice: React.FC = () => {
  const error = useUIStore((s) => s.lockSyncError);
  const locked = useUIStore((s) => s.lockScreenVisible);
  const setLockSyncError = useUIStore((s) => s.setLockSyncError);
  if (!error) return null;
  return (
    <Toast type="error" onDismiss={locked ? undefined : () => setLockSyncError(null)}>
      {locked
        ? 'The last sync before locking failed. Unlock the vault to see why.'
        : `The last sync before locking failed, so the synced copy may be out of date. ${error}`}
    </Toast>
  );
};

const Toast: React.FC<{
  type: NotificationItem['type'];
  onDismiss?: () => void;
  children: React.ReactNode;
}> = ({ type, onDismiss, children }) => (
  <div
    // Errors interrupt screen readers; everything else waits its turn.
    role={type === 'error' ? 'alert' : 'status'}
    className="toast pointer-events-auto w-full"
    style={{ borderLeft: `3px solid ${TYPE_COLOUR[type]}` }}
    data-type={type}
  >
    <span className="min-w-0 flex-1 break-words">{children}</span>
    {onDismiss && (
      <button
        type="button"
        className="btn-ghost flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-base leading-none"
        style={{ color: 'var(--color-text-muted)' }}
        aria-label="Dismiss notification"
        onClick={onDismiss}
      >
        &times;
      </button>
    )}
  </div>
);

export const ToastHost: React.FC = () => {
  const notifications = useUIStore((s) => s.notifications);
  const removeNotification = useUIStore((s) => s.removeNotification);

  // Portal + z-[150]: above dialogs (z-50) so a dialog's own feedback shows, but below the
  // host-key prompt (z-[200]). The column ignores clicks; only the toasts take them.
  return createPortal(
    <div className="pointer-events-none fixed bottom-10 right-4 z-[150] flex w-[360px] max-w-[calc(100vw-2rem)] flex-col items-end gap-2">
      <LockSyncNotice />
      {notifications.map((n) => (
        <Toast key={n.id} type={n.type} onDismiss={() => removeNotification(n.id)}>
          {n.message}
        </Toast>
      ))}
    </div>,
    document.body
  );
};
