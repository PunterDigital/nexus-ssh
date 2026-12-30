import { describe, expect, it } from 'vitest';
import {
  FTP_UNDECIDED,
  S3_HTTP_REFUSED,
  isRemoteHttp,
  syncSafetyProblem,
} from '../../src/shared/sync-safety';

describe('syncSafetyProblem', () => {
  it('waits for a choice on an FTP connection without one', () => {
    expect(syncSafetyProblem({ type: 'ftp', host: 'files.example.com' })).toBe(FTP_UNDECIDED);
    expect(syncSafetyProblem({ type: 'ftp', ftpTls: true })).toBeNull();
    expect(syncSafetyProblem({ type: 'ftp', ftpTls: false })).toBeNull();
  });

  it('waits for a yes to http on another computer', () => {
    const s3 = { type: 's3' as const, endpoint: 'http://minio.example.com' };
    expect(syncSafetyProblem(s3)).toBe(S3_HTTP_REFUSED);
    expect(syncSafetyProblem({ ...s3, allowHttp: true })).toBeNull();
    expect(syncSafetyProblem({ type: 's3' })).toBeNull();
  });

  it('leaves the other backends alone', () => {
    expect(syncSafetyProblem({ type: 'sftp', host: 'a' })).toBeNull();
    expect(syncSafetyProblem({ type: 'filesystem' })).toBeNull();
  });
});

describe('isRemoteHttp', () => {
  it.each([
    'http://192.168.1.20:9000',
    'HTTP://minio.example.com',
    ' http://minio.example.com',
    'http://127.0.0.1.example.com',
    'http://localhost.example.com',
    'http://localhost@minio.example.com',
  ])('%s is on another computer', (endpoint) => {
    expect(isRemoteHttp(endpoint)).toBe(true);
  });

  it.each([
    'https://minio.example.com',
    'http://localhost:9000',
    'http://127.0.0.1:9000',
    'http://[::1]:9000',
    'minio.example.com',
    '',
    undefined,
  ])('%s is fine', (endpoint) => {
    expect(isRemoteHttp(endpoint)).toBe(false);
  });
});
