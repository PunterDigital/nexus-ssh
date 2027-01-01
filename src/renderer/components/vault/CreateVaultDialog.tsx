import React, { useState, useCallback, useMemo } from 'react';
import { useVaultStore } from '../../stores';
import { Check, LockKeyhole, Usb } from 'lucide-react';
import { Icon } from '../common/Icon';
import { Button, Field, Input, PasswordInput, Textarea, cx } from '../ui';
import { LockCard, LockLayout, UnlockError } from './LockLayout';
import { isMacPlatform } from '../../../shared/hardware-key';
import {
  calculatePasswordStrength,
  masterPasswordProblem,
  type PasswordStrength,
  type StrengthResult,
} from '../../../shared/password-strength';

// ============================================================
// CreateVaultDialog — full-screen vault creation flow (design system: #2366)
// ============================================================

/** macOS enrols hardware keys touch-only (#6042): Electron there can't ask for a PIN. */
const IS_MAC = isMacPlatform(typeof navigator === 'undefined' ? undefined : navigator.platform);
const ACCOUNT = IS_MAC ? 'Mac account' : 'Windows account';

// Strength colours are status tokens, so they follow the theme.
const STRENGTH_TEXT: Record<PasswordStrength, string> = {
  weak: 'text-danger',
  fair: 'text-warning',
  good: 'text-success',
  strong: 'text-success',
};
const STRENGTH_FILL: Record<PasswordStrength, string> = {
  weak: 'bg-danger',
  fair: 'bg-warning',
  good: 'bg-success',
  strong: 'bg-success',
};

/** Four-segment meter: one segment per strength step. */
export function StrengthMeter({ strength }: { strength: StrengthResult }): React.ReactElement {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-caption">
        <span className="text-fg-muted">Password strength</span>
        <span className={cx('font-medium', STRENGTH_TEXT[strength.level])}>
          {strength.label}
        </span>
      </div>
      <div
        className="grid grid-cols-4 gap-1"
        role="meter"
        aria-label="Password strength"
        aria-valuemin={0}
        aria-valuemax={4}
        aria-valuenow={strength.score}
        aria-valuetext={strength.label}
      >
        {[1, 2, 3, 4].map((step) => (
          <span
            key={step}
            className={cx(
              'h-1 rounded-full transition-colors duration-(--duration-base) ease-standard',
              step <= strength.score ? STRENGTH_FILL[strength.level] : 'bg-surface-raised'
            )}
          />
        ))}
      </div>
    </div>
  );
}

interface CreateVaultDialogProps {
  onSuccess: () => void | Promise<void>;
  onBack: () => void;
}

export function CreateVaultDialog({
  onSuccess,
  onBack,
}: CreateVaultDialogProps): React.ReactElement {
  const createVault = useVaultStore((s) => s.createVault);
  const createPasswordlessVault = useVaultStore((s) => s.createPasswordlessVault);
  const vaultLoading = useVaultStore((s) => s.loading);
  const vaultError = useVaultStore((s) => s.error);

  const [vaultName, setVaultName] = useState('');
  const [useHardwareKey, setUseHardwareKey] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [description, setDescription] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const strength = useMemo(() => calculatePasswordStrength(password), [password]);

  const passwordProblem = useMemo(() => masterPasswordProblem(password), [password]);

  const passwordsMatch = password === confirmPassword && confirmPassword.length > 0;
  const canCreate = useHardwareKey
    ? vaultName.trim().length > 0 && !vaultLoading
    : vaultName.trim().length > 0 &&
      passwordsMatch &&
      passwordProblem === null &&
      !vaultLoading;

  const handleCreate = useCallback(async () => {
    if (!canCreate) return;
    setLocalError(null);

    try {
      if (useHardwareKey) {
        await createPasswordlessVault(vaultName.trim());
        await onSuccess();
        return;
      }

      if (password !== confirmPassword) {
        setLocalError('Passwords do not match');
        return;
      }

      await createVault(password, vaultName.trim() || undefined);
      await onSuccess();
    } catch {
      // Error displayed from store
    }
  }, [
    canCreate,
    useHardwareKey,
    vaultName,
    password,
    confirmPassword,
    createVault,
    createPasswordlessVault,
    onSuccess,
  ]);

  const displayError = localError || vaultError;

  return (
    <LockLayout>
      <LockCard size="md" className="animate-slide-up">
        {/* Header */}
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="flex size-12 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Icon icon={LockKeyhole} size={24} />
          </div>
          <h1 className="text-heading font-semibold text-fg">Create New Vault</h1>
          <p className="text-body-sm text-fg-muted">
            Your vault encrypts all connections, keys, and credentials with Argon2id +
            SQLCipher.
          </p>
        </div>

        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreate();
          }}
        >
          <Field label="Vault name" required>
            <Input
              value={vaultName}
              onChange={(e) => setVaultName(e.target.value)}
              placeholder="My Vault"
              autoFocus
              disabled={vaultLoading}
            />
          </Field>

          {/* Unlock method */}
          <label
            className={cx(
              'flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors duration-(--duration-fast)',
              useHardwareKey
                ? 'border-accent bg-accent-soft'
                : 'border-line bg-surface-sunken hover:border-line-strong'
            )}
          >
            <input
              type="checkbox"
              checked={useHardwareKey}
              onChange={(e) => setUseHardwareKey(e.target.checked)}
              disabled={vaultLoading}
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-accent focus-ring"
            />
            <span className="flex flex-col gap-0.5">
              <span className="flex items-center gap-1.5 text-body font-medium text-fg">
                <Icon icon={Usb} size={14} className="text-fg-muted" />
                Passwordless — unlock with hardware key
              </span>
              <span className="text-body-sm text-fg-muted">
                Use a FIDO2 security key (YubiKey 5+, Trezor Safe, etc.) as the only way
                to unlock this vault. The key never leaves your device, and the vault
                cannot be opened without it.
              </span>
            </span>
          </label>

          {useHardwareKey ? (
            <div className="flex flex-col gap-2 rounded-md bg-surface-sunken px-3 py-2 text-body-sm text-fg-secondary">
              <p>
                When you click{' '}
                <strong className="font-semibold text-fg">Create with Hardware Key</strong>,
                you'll be asked to insert and touch your security key. The key&apos;s PRF
                extension produces the encryption secret — losing the key means losing the
                vault.
                {IS_MAC
                  ? " On macOS you'll only be asked to touch the key, not for its PIN."
                  : null}
              </p>
              <p>
                <strong className="font-semibold text-fg">It also needs your {ACCOUNT} on this computer.</strong>{' '}
                If that account is removed or its password is reset, or you move to another computer, this
                vault can&apos;t be opened any more. To avoid that, use a master password and add the key in
                Settings afterwards.
              </p>
            </div>
          ) : (
            <>
              <Field
                label="Master password"
                required
                hint={
                  password.length > 0 && passwordProblem
                    ? passwordProblem
                    : 'You need it to open the vault. It cannot be recovered.'
                }
              >
                <PasswordInput
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Choose a strong password"
                  disabled={vaultLoading}
                  autoComplete="new-password"
                />
              </Field>
              {password.length > 0 && <StrengthMeter strength={strength} />}

              <Field
                label="Confirm password"
                required
                error={
                  confirmPassword.length > 0 && !passwordsMatch
                    ? 'Passwords do not match'
                    : undefined
                }
              >
                <PasswordInput
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repeat your password"
                  disabled={vaultLoading}
                  autoComplete="new-password"
                />
              </Field>
              {passwordsMatch && (
                <p className="-mt-2 flex items-center gap-1 text-caption text-success">
                  <Icon icon={Check} size={12} />
                  Passwords match
                </p>
              )}
            </>
          )}

          <Field label="Description" hint="Optional.">
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Personal servers, work infrastructure..."
              rows={2}
              disabled={vaultLoading}
              className="resize-none"
            />
          </Field>

          <UnlockError message={displayError} />

          <div className="grid grid-cols-2 gap-3 pt-2">
            <Button variant="ghost" size="lg" onClick={onBack} disabled={vaultLoading}>
              Back
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="lg"
              loading={vaultLoading}
              disabled={!canCreate}
            >
              {vaultLoading
                ? useHardwareKey
                  ? 'Touch your key…'
                  : 'Creating…'
                : useHardwareKey
                  ? 'Create with Hardware Key'
                  : 'Create Vault'}
            </Button>
          </div>
        </form>
      </LockCard>
    </LockLayout>
  );
}

export default CreateVaultDialog;
