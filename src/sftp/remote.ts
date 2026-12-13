import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Client, SFTPWrapper, Stats } from 'ssh2';
import { LiteSshError } from '../core/errors.js';
import { checkCancelled, type Metadata, type ReadHandle, type TransferFileSystem, type WriteHandle } from './filesystem.js';
import { TRANSFER_LIMITS } from './types.js';
import { observeConnectionClose } from './connectionClose.js';

export function normalizeRemotePath(value: string): string {
  if (!value.startsWith('/') || value.includes('\0') || value.length > 32_768) {
    throw new LiteSshError('INVALID_REMOTE_PATH', 'Use an absolute Linux POSIX remote path without NUL characters.');
  }
  // Preserve every component until resolvePath has applied the link policy.
  // Lexically removing link/.. can otherwise select a different real object.
  return value;
}

function metadata(stats: Stats): Metadata {
  return {
    kind: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'special',
    size: stats.size,
    mtime: stats.mtime * 1000,
    mode: stats.mode
  };
}

export interface RemoteOpenOptions {
  /** Handshake timeout in ms, defaults to 15_000ms. Unit tests can inject short timeouts. */
  timeoutMs?: number;
  /** Narrow lifecycle callback receiving the pending cleanup ticket when open fails or times out. */
  onPendingCleanup?: (cleanup: Promise<{ confirmed: boolean }>) => void;
}

/** One task owns one channel; ending it never ends a shared SSH client. */
export class RemoteFileSystem implements TransferFileSystem {
  readonly paths = path.posix;
  readonly platform = 'posix' as const;
  private closed = false;
  private confirmClosed!: () => void;
  /** Physical channel/parent close witness; a disposal deadline never resolves it. */
  readonly whenClosed = new Promise<void>(resolve => { this.confirmClosed = resolve; });
  private stopObservingConnection?: () => void;
  private unusable = false;
  private closing?: Promise<boolean>;
  private readonly checkedCommit = new Set<boolean>();
  private readonly pending = new Set<(error: Error) => void>();
  effectUnknown = false;
  private failPending(error: LiteSshError): void {
    this.unusable = true;
    for (const reject of [...this.pending]) reject(error);
  }
  private readonly onClose = (): void => {
    if (this.closed) return;
    this.closed = true; // Actual channel or parent transport close proves teardown.
    this.stopObservingConnection?.();
    this.stopObservingConnection = undefined;
    this.confirmClosed();
    this.failPending(new LiteSshError('CONNECTION_LOST', 'The owned SFTP channel closed.'));
  };
  private readonly onError = (): void => {
    this.failPending(new LiteSshError('SFTP_CHANNEL_ERROR', 'The owned SFTP channel failed; closure is not yet confirmed.'));
  };

  constructor(
    private readonly channel: SFTPWrapper,
    private readonly timeoutMs = 15_000,
    private readonly closeTimeoutMs = 2000,
    parent?: Client,
  ) {
    channel.on('close', this.onClose);
    channel.on('error', this.onError);
    if (parent) this.stopObservingConnection = observeConnectionClose(parent, this.onClose);
  }
  static async open(client: Client, options?: RemoteOpenOptions): Promise<RemoteFileSystem> {
    const timeoutMs = options?.timeoutMs ?? 15_000;
    return new Promise<RemoteFileSystem>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      let cleanupResolved = false;
      let lateChannel: SFTPWrapper | undefined;
      let resolveCleanup!: (result: { confirmed: boolean }) => void;
      const cleanupPromise = new Promise<{ confirmed: boolean }>(res => {
        resolveCleanup = res;
      });

      const onLateChannelClose = (): void => {
        triggerConfirm();
      };

      const triggerConfirm = (): void => {
        if (cleanupResolved) return;
        cleanupResolved = true;
        client.removeListener('close', onClientClose);
        if (lateChannel) {
          lateChannel.removeListener('close', onLateChannelClose);
        }
        resolveCleanup({ confirmed: true });
      };

      const notifyPendingCleanup = (): void => {
        try {
          options?.onPendingCleanup?.(cleanupPromise);
        } catch {
          // Do not let synchronous throw in onPendingCleanup escape or cause unhandled rejections
        }
      };

      const onClientClose = (): void => {
        triggerConfirm();
        if (!settled) {
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          notifyPendingCleanup();
          reject(new LiteSshError(
            'SFTP_UNAVAILABLE',
            'The SSH client closed before the SFTP channel became ready.',
            { cleanupPending: !cleanupResolved }
          ));
        }
      };

      // Synchronously register pre-listener on client before calling client.sftp.
      // timer is declared above so there is no TDZ even if 'close' fires synchronously.
      client.once('close', onClientClose);

      timer = setTimeout(() => {
        settled = true;
        notifyPendingCleanup();
        reject(new LiteSshError(
          'SFTP_UNAVAILABLE',
          'Opening the SFTP channel timed out.',
          { cleanupPending: !cleanupResolved }
        ));
      }, timeoutMs);

      try {
        client.sftp((error, chan) => {
          if (timer !== undefined) clearTimeout(timer);
          if (settled) {
            if (chan) {
              lateChannel = chan;
              chan.once('close', onLateChannelClose);
              try {
                chan.end();
              } catch {
                // channel.end() throw is not closure: keep waiting for chan.close or client.close
              }
            }
            return;
          }
          settled = true;
          if (error) {
            if (chan) {
              lateChannel = chan;
              chan.once('close', onLateChannelClose);
              try {
                chan.end();
              } catch {
                // channel.end() throw is not closure: keep waiting for chan.close or client.close
              }
            }
            notifyPendingCleanup();
            reject(new LiteSshError(
              'SFTP_UNAVAILABLE',
              'The server could not open an SFTP channel.',
              { cleanupPending: !cleanupResolved }
            ));
          } else {
            // Take channel ownership before returning to ssh2. A close/error
            // may follow this callback synchronously, before any awaiting
            // caller resumes; resolving the raw channel would lose that event.
            const remote = new RemoteFileSystem(chan, undefined, undefined, client);
            client.removeListener('close', onClientClose);
            resolve(remote);
          }
        });
      } catch {
        if (timer !== undefined) clearTimeout(timer);
        settled = true;
        client.removeListener('close', onClientClose);
        reject(new LiteSshError('SFTP_UNAVAILABLE', 'The server could not open an SFTP channel.'));
      }
    });
  }
  key(value: string): string { return this.paths.normalize(value); }
  validate(value: string): void { normalizeRemotePath(value); }

  private request<T>(invoke: (done: (error: Error | null | undefined, result: T) => void) => void, writes = false): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.unusable) { reject(new LiteSshError('CONNECTION_LOST', 'The SFTP channel cannot accept operations.')); return; }
      let settled = false;
      const finish = (error: Error | null | undefined, result?: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(fail);
        if (error) reject(error); else resolve(result as T);
      };
      const fail = (error: Error): void => {
        if (writes) this.effectUnknown = true;
        if (error instanceof LiteSshError) {
          finish(new LiteSshError(error.code, error.message, { ...error.details, effectPossible: writes }));
        } else { finish(error); }
      };
      // A timeout stops dispatch on this channel only. Reject every in-flight
      // operation through its own fail hook (including uncertain writes); only
      // actual channel/parent closure can subsequently release the reservation.
      const timer = setTimeout(() => this.failPending(new LiteSshError(
        'SFTP_REQUEST_TIMEOUT', 'An SFTP operation did not settle; its effects will not be guessed or replayed.'
      )), this.timeoutMs);
      this.pending.add(fail);
      try {
        invoke((error, result) => {
          // ssh2 can reject outstanding callbacks BEFORE emitting close. A
          // numeric code identifies an actual SFTP STATUS reply; a callback
          // error without one cannot prove that the server rejected a write.
          // Keep synchronous invocation failures separate (not dispatched).
          if (error && typeof (error as { code?: unknown }).code !== 'number') {
            fail(new LiteSshError(
              writes ? 'SFTP_OUTCOME_UNKNOWN' : 'SFTP_CHANNEL_ERROR',
              writes
                ? 'An SFTP write callback lost its protocol outcome. Effects are not guessed or replayed.'
                : 'An SFTP callback failed without a protocol status.'
            ));
          } else { finish(error, result); }
        });
      } catch (error) { finish(error as Error); }
    });
  }
  async lstat(value: string): Promise<Metadata | undefined> {
    try { return metadata(await this.request<Stats>(done => this.channel.lstat(value, done))); }
    catch (error) {
      if ((error as { code?: number }).code === 2) return undefined;
      throw error;
    }
  }
  readlink(value: string): Promise<string> { return this.request(done => this.channel.readlink(value, done)); }
  async *entries(value: string, signal?: AbortSignal): AsyncIterable<string> {
    if (signal) checkCancelled(signal);
    const handle = await this.request<Buffer>(done => this.channel.opendir(value, done));
    let emptyBatches = 0;
    try {
      for (;;) {
        if (signal) checkCancelled(signal);
        const batch = await this.request<import('ssh2').FileEntryWithStats[] | false>(done => {
          // The public handle overload reports STATUS EOF as an error, unlike
          // the path overload which collects all entries internally.
          this.channel.readdir(handle, (error, entries) => {
            if ((error as { code?: number } | undefined)?.code === 1) done(undefined, false);
            else done(error, entries);
          });
        });
        if (signal) checkCancelled(signal);
        if (batch === false) break;
        // ssh2 filters '.' and '..' from NAME replies. An empty filtered
        // batch is not STATUS EOF: keep reading instead of losing later files.
        // Bound no-progress replies as well as the planner's actual entries,
        // so a peer cannot keep an empty generator busy forever.
        let hasEntries = false;
        for (const entry of batch) {
          if (entry.filename === '.' || entry.filename === '..') continue;
          hasEntries = true;
          yield entry.filename;
        }
        if (!hasEntries && ++emptyBatches > TRANSFER_LIMITS.entries) {
          throw new LiteSshError(
            'RESOURCE_LIMIT',
            'Directory enumeration exceeded its empty-reply budget before EOF.',
            { resource: 'emptyDirectoryBatches', limit: TRANSFER_LIMITS.entries }
          );
        }
      }
    } finally {
      // Once the channel is unusable, disposal owns all remaining handles.
      // A CLOSE per ancestor would mask the original error during unwinding.
      if (!this.unusable) {
        await this.request<void>(done => this.channel.close(handle, error => done(error, undefined)));
      }
    }
  }
  mkdir(value: string): Promise<void> {
    return this.request(done => this.channel.mkdir(value, { mode: 0o700 }, error => done(error, undefined)), true);
  }
  private file(handle: Buffer): ReadHandle & WriteHandle {
    return {
      stat: async () => metadata(await this.request<Stats>(done => this.channel.fstat(handle, done))),
      read: (buffer, position) => this.request<number>(done => this.channel.read(handle, buffer, 0, buffer.length, position, (error, length) => {
        // ssh2 reports EOF as status code 1 with zero bytes in some servers.
        if ((error as { code?: number } | undefined)?.code === 1) done(undefined, 0);
        else done(error, length);
      })),
      write: (buffer, length, position) => this.request<void>(done => this.channel.write(handle, buffer, 0, length, position, error => done(error, undefined)), true),
      chmod: mode => this.request<void>(done => this.channel.fchmod(handle, mode, error => done(error, undefined)), true),
      close: () => this.request<void>(done => this.channel.close(handle, error => done(error, undefined)))
    };
  }
  async openRead(value: string): Promise<ReadHandle> {
    return this.file(await this.request<Buffer>(done => this.channel.open(value, 'r', done)));
  }
  async createExclusive(value: string): Promise<WriteHandle> {
    try {
      return this.file(await this.request<Buffer>(done => this.channel.open(value, 'wx', { mode: 0o600 }, done), true));
    } catch (error) {
      if (error instanceof LiteSshError && error.details.effectPossible === true) {
        throw new LiteSshError('SFTP_CREATE_OUTCOME_UNKNOWN', 'Exclusive SFTP creation did not settle. The attempted name is reported without guessing ownership.', { possibleResidualPath: value });
      }
      throw error;
    }
  }
  private async publish(temporary: string, final: string, overwrite: boolean, writes: boolean): Promise<void> {
    await this.request<void>(done => {
      try {
        const operation = overwrite ? this.channel.ext_openssh_rename.bind(this.channel) : this.channel.ext_openssh_hardlink.bind(this.channel);
        operation(temporary, final, error => done(error, undefined));
      } catch {
        throw new LiteSshError('COMMIT_UNSUPPORTED', 'The server does not advertise the required safe SFTP publication extension. No delete-and-copy fallback is used.');
      }
    }, writes).catch(error => {
      if ((error as { code?: number }).code === 8) {
        throw new LiteSshError('COMMIT_UNSUPPORTED', 'The server refused the required safe SFTP publication extension.');
      }
      throw error;
    });
  }
  async checkCommit(overwrite: boolean): Promise<void> {
    if (this.checkedCommit.has(overwrite)) return;
    // Use only ssh2's public extension APIs. Identical source/destination is
    // nonmutating (rename is a no-op, hardlink cannot replace that same name),
    // including a race where another client creates our random probe name.
    const probe = `/.lite-ssh-capability-${randomUUID()}`;
    try { await this.publish(probe, probe, overwrite, false); }
    catch (error) {
      if (error instanceof LiteSshError) throw error;
      const code = (error as { code?: unknown }).code;
      // A normal protocol status proves an advertised extension was reached;
      // unsupported status 8 is already mapped by publish. Actual path access
      // and I/O are still independently validated during planning/execution.
      if (typeof code !== 'number' || code < 1 || code > 7) throw error;
    }
    this.checkedCommit.add(overwrite);
  }
  async commit(temporary: string, final: string, overwrite: boolean): Promise<boolean> {
    await this.publish(temporary, final, overwrite, true);
    return !overwrite;
  }
  unlink(value: string): Promise<void> {
    return this.request(done => this.channel.unlink(value, error => done(error, undefined)), true);
  }
  dispose(): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    this.closing ??= new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (confirmed: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(confirmed);
      };
      const done = (): void => finish(true);
      const timer = setTimeout(() => {
        this.failPending(new LiteSshError('SFTP_CLOSE_TIMEOUT', 'SFTP channel closure was not confirmed.'));
        finish(false); // Never synthesize an onClose event.
      }, this.closeTimeoutMs);
      void this.whenClosed.then(done);
      this.failPending(new LiteSshError('CONNECTION_LOST', 'The owned SFTP channel is being closed.'));
      try { this.channel.end(); } catch { finish(false); }
    });
    return this.closing;
  }
}
