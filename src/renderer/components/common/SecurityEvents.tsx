import React, { useEffect, useState } from 'react';
import { useUIStore } from '../../stores/ui-store';
import { SECURITY_EVENTS, type SecurityEvent } from '../../../shared/security-events';

// ============================================================
// SecurityEvents — the vault's last 500 security events, newest first (#7484)
// ============================================================

export function SecurityEvents(): React.ReactElement {
  const addNotification = useUIStore((s) => s.addNotification);
  const [events, setEvents] = useState<SecurityEvent[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.nexus.securityEvents
      .list()
      .then((list) => {
        if (!cancelled) setEvents(list);
      })
      .catch((err: Error) => addNotification('error', err.message));
    return () => {
      cancelled = true;
    };
  }, [addNotification]);

  if (!events?.length) {
    return (
      <p className="px-4 py-3 text-body-sm text-fg-muted">
        {events ? 'Nothing recorded yet. Unlocks, viewed keys and changed server keys show up here.' : 'Loading…'}
      </p>
    );
  }
  return (
    <ul
      aria-label="Security events"
      tabIndex={0}
      className="max-h-80 divide-y divide-line overflow-y-auto focus-ring-inset"
    >
      {events.map((e, i) => (
        <li key={`${e.at}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2">
          <span className={e.kind === 'unlock_failed' ? 'text-body text-danger' : 'text-body text-fg'}>
            {SECURITY_EVENTS[e.kind]}
          </span>
          <time dateTime={e.at} className="text-body-sm text-fg-muted">
            {new Date(e.at).toLocaleString()}
          </time>
        </li>
      ))}
    </ul>
  );
}
