import { describe, expect, it } from 'vitest';
import { connectionWarnings, sameConnection } from '../../src/renderer/lib/sync-connection';
import type { BackendConfig } from '../../src/shared/types';

const saved: BackendConfig = {
  type: 'ftp',
  host: 'files.example.com',
  username: 'syncer',
  password: 'made-up-pass',
  ftpTls: true,
};

describe('sameConnection', () => {
  it('ignores key order and fields that were typed in and emptied again', () => {
    expect(sameConnection({ type: 'sftp' }, { type: 'sftp', host: '', port: undefined })).toBe(true);
    expect(sameConnection({ type: 'sftp', host: 'a', port: 22 }, { port: 22, host: 'a', type: 'sftp' })).toBe(true);
  });

  it('sees a changed, added, removed or explicitly turned off field', () => {
    expect(sameConnection(saved, { ...saved, host: 'files.example.co' })).toBe(false);
    expect(sameConnection(saved, { ...saved, remotePath: '/x' })).toBe(false);
    expect(sameConnection(saved, { ...saved, password: '' })).toBe(false);
    expect(sameConnection({ type: 'ftp' }, { type: 'ftp', ftpTls: false })).toBe(false);
  });
});

describe('connectionWarnings', () => {
  it('asks when the saved password would go to another server', () => {
    expect(connectionWarnings(saved, { ...saved, host: 'other.example.com' })).toEqual([
      { kind: 'server-changed', from: 'files.example.com', to: 'other.example.com' },
    ]);
  });

  it('does not ask for the same server, a new password, or a first setup', () => {
    expect(connectionWarnings(saved, { ...saved, host: 'FILES.example.com ' })).toEqual([]);
    expect(connectionWarnings(saved, { ...saved, host: 'other.example.com', password: 'new' })).toEqual([]);
    expect(connectionWarnings({ type: 'ftp' }, saved)).toEqual([]);
  });

  it('asks when FTPS is turned off, once', () => {
    const plain = { ...saved, ftpTls: false };
    expect(connectionWarnings(saved, plain)).toEqual([{ kind: 'encryption-off' }]);
    expect(connectionWarnings({ type: 'sftp' }, plain)).toEqual([{ kind: 'encryption-off' }]);
    expect(connectionWarnings(plain, { ...plain, remotePath: '/new' })).toEqual([]);
  });
});
