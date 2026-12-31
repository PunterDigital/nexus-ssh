import React, { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useUIStore } from '../../stores/ui-store';
import { syncSafetyProblem } from '../../../shared/sync-safety';
import type { BackendConfig } from '../../../shared/types';
import { Icon } from '../common/Icon';
import { Button } from '../ui';

// ============================================================
// SyncSafetyNotice — a bar under the header while the open vault's sync is paused because its
// connection isn't encrypted and nobody chose that (#7492). A sync on lock fails without a
// message, so this says it. Hidden in Settings, where the form itself explains it.
// ============================================================

export function SyncSafetyNotice(): React.ReactElement | null {
  const currentView = useUIStore((s) => s.currentView);
  const openSettings = useUIStore((s) => s.openSettings);
  const [problem, setProblem] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  // Read again on every view change: the way to fix it leads through Settings.
  useEffect(() => {
    let current = true;
    window.nexus.sync
      .getConfig()
      .then((config: unknown) => {
        const connection = (config as { backendConfig?: BackendConfig } | null)?.backendConfig;
        if (current) setProblem(connection ? syncSafetyProblem(connection) : null);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [currentView]);

  if (!problem || dismissed || currentView === 'settings') return null;

  return (
    <div
      role="region"
      aria-label="Vault sync is paused"
      className="flex flex-wrap items-center gap-3 border-b border-line bg-warning-soft px-4 py-2 text-body-sm text-fg"
    >
      <Icon icon={TriangleAlert} size={14} className="text-warning" />
      <span className="min-w-0 flex-1">{problem}</span>
      <Button size="sm" variant="ghost" onClick={() => setDismissed(true)}>
        Later
      </Button>
      <Button size="sm" onClick={() => openSettings('sync')}>
        Open sync settings
      </Button>
    </div>
  );
}
