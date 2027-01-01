import React, { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useUIStore } from '../../stores/ui-store';
import type { KnownHostEntry } from '../../../shared/types';
import { IconButton } from '../ui';

// ============================================================
// SavedServerKeys — the server keys accepted with "Always Accept" (#7491). Without its saved key
// a server is asked about again on the next connection.
// ============================================================

export function SavedServerKeys(): React.ReactElement {
  const addNotification = useUIStore((s) => s.addNotification);
  const [keys, setKeys] = useState<KnownHostEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.nexus.knownHosts
      .list()
      .then((list) => {
        if (!cancelled) setKeys(list);
      })
      .catch((err: Error) => addNotification('error', err.message));
    return () => {
      cancelled = true;
    };
  }, [addNotification]);

  const remove = async (entry: KnownHostEntry) => {
    try {
      await window.nexus.knownHosts.delete(entry.id);
      setKeys((list) => list?.filter((k) => k.id !== entry.id) ?? null);
    } catch (err) {
      addNotification('error', (err as Error).message);
    }
  };

  if (!keys?.length) {
    return (
      <p className="px-4 py-3 text-body-sm text-fg-muted">
        {keys ? 'No server keys saved yet. “Always Accept” on a new server saves its key here.' : 'Loading…'}
      </p>
    );
  }
  return (
    <ul aria-label="Saved server keys" className="max-h-80 divide-y divide-line overflow-y-auto">
      {keys.map((k) => (
        <li key={k.id} className="flex items-center gap-3 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="truncate text-body font-medium text-fg">
              {k.hostname}:{k.port}
            </p>
            <p className="text-body-sm text-fg-muted">
              {k.keyType}, saved {new Date(k.firstSeen).toLocaleDateString()}
              {!k.trusted && ', not trusted'}
            </p>
            <p className="break-all font-code text-body-sm text-fg-secondary">{k.fingerprint}</p>
          </div>
          <IconButton
            icon={Trash2}
            size="sm"
            label={`Remove the saved key of ${k.hostname}:${k.port}`}
            onClick={() => void remove(k)}
          />
        </li>
      ))}
    </ul>
  );
}
