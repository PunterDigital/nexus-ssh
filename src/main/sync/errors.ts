/**
 * The sync server's SSH host key isn't the trusted one (#7447). Someone may be between this
 * device and the server, so this is always shown, never just logged.
 */
export class HostKeyChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostKeyChangedError';
  }
}
