import { useState } from 'react';
import type { PasswordOwner } from '../../shared/types';

/**
 * The password field of something that may have one saved (#7488). The window doesn't have it, only
 * that there is one, and gets it when the user selects Show. An untouched field keeps it, and so
 * does one that was only typed in and emptied again. To remove it, show it and clear the field.
 */
export function useSavedPassword(owner: PasswordOwner, id: string | undefined, hasPassword: boolean) {
  const [value, setValue] = useState('');
  /** The saved password, once it was shown. */
  const [saved, setSaved] = useState<string | null>(null);

  const isSaved = id !== undefined && hasPassword;
  const removes = isSaved && saved !== null && value === '';
  const keeps = isSaved && (saved === null ? value === '' : value === saved);

  return {
    value,
    setValue,
    show: async () => {
      if (!isSaved || saved !== null || value !== '') return;
      const password = (await window.nexus.savedPassword(owner, id)) ?? '';
      setSaved(password);
      setValue(password);
    },
    /** What to save: undefined keeps the saved one, null is no password. */
    change: keeps ? undefined : value || null,
    hint: removes
      ? 'The saved password is removed when you save.'
      : keeps && saved === null
        ? 'A password is saved. Type a new one to replace it, or show it to change or remove it.'
        : 'Stored encrypted in this vault.',
    placeholder: keeps ? 'Saved' : 'Enter password',
  };
}
