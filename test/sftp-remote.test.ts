import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Client, SFTPWrapper } from 'ssh2';
import { RemoteFileSystem } from '../src/sftp/remote.js';
import { TRANSFER_LIMITS } from '../src/sftp/types.js';

class Channel extends EventEmitter {
  ended = 0;
  opens = 0;
  probes: Array<[string, string, boolean]> = [];
  closeOnEnd = true;
  unsupported = false;
  denied = false;
  end(): void { this.ended++; if (this.closeOnEnd) queueMicrotask(() => this.emit('close')); }
  // Deliberately unsettle reads/opens to reproduce callbacks lost after send.
  lstat(): void {}
  open(): void { this.opens++; }
  ext_openssh_hardlink(from: string, to: string, callback: (error: Error) => void): void {
    this.probe(from, to, false, callback);
  }
  ext_openssh_rename(from: string, to: string, callback: (error: Error) => void): void {
    this.probe(from, to, true, callback);
  }
  private probe(from: string, to: string, overwrite: boolean, callback: (error: Error) => void): void {
    this.probes.push([from, to, overwrite]);
    if (this.unsupported) throw new Error('fixture unadvertised extension');
    callback(Object.assign(new Error('fixture status'), { code: this.denied ? 8 : 2 }));
  }
}
const remote = (channel: Channel) => new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);

for (const event of ['close', 'error'] as const) {
  test(`SFTP open owns an immediate ${event} before the successful callback returns`, async () => {
    const channel = new Channel();
    let listenersAfterCallback = 0;
    const client = Object.assign(new EventEmitter(), {
      sftp(callback: (error: Error | undefined, channel: SFTPWrapper) => void) {
        callback(undefined, channel as unknown as SFTPWrapper);
        listenersAfterCallback = channel.listenerCount(event);
        if (event === 'error') channel.emit('error', new Error('fixture immediate error'));
        else channel.emit('close');
      },
    });
    const fs = await RemoteFileSystem.open(client as unknown as Client);
    try {
      assert.ok(listenersAfterCallback > 0, 'ownership must precede callback return, not the await continuation');
      await assert.rejects(fs.lstat('/synthetic'), { code: 'CONNECTION_LOST' });
      assert.equal(channel.ended, 0, 'receiving an event must not prematurely end the channel');
      assert.equal(await fs.dispose(), true);
      assert.equal(channel.ended, event === 'close' ? 0 : 1);
    } finally { await fs.dispose(); }
  });
}

test('SFTP error rejects pending operations but is not a confirmed close event', async () => {
  const channel = new Channel();
  channel.closeOnEnd = false;
  const fs = remote(channel);
  const operation = fs.lstat('/synthetic');
  channel.emit('error', new Error('fixture protocol error'));
  await assert.rejects(operation, { code: 'SFTP_CHANNEL_ERROR' });
  let settled = false;
  const closing = fs.dispose().then(value => { settled = true; return value; });
  await sleep(5);
  assert.equal(settled, false);
  assert.equal(channel.ended, 1);
  channel.emit('close');
  assert.equal(await closing, true);
  assert.equal(fs.effectUnknown, false);
});

test('a disposal deadline returns unconfirmed and never synthesizes closed state', async () => {
  const channel = new Channel();
  channel.closeOnEnd = false;
  const fs = remote(channel);
  let physicallyClosed = false;
  void fs.whenClosed.then(() => { physicallyClosed = true; });
  assert.equal(await fs.dispose(), false);
  assert.equal(await fs.dispose(), false);
  assert.equal(physicallyClosed, false);
  assert.equal(channel.ended, 1);
  channel.emit('close');
  await fs.whenClosed;
  assert.equal(physicallyClosed, true);
  assert.equal(await fs.dispose(), true);
});

test('parent close confirms an already pending SFTP disposal without waiting for its deadline', async () => {
  const channel = new Channel();
  channel.closeOnEnd = false;
  const parent = new EventEmitter();
  const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25, parent as unknown as Client);
  const closing = fs.dispose();
  parent.emit('close');
  assert.equal(await closing, true);
  assert.equal(channel.ended, 1);
});

test('one parent-close listener retires all owned SFTP channels without ending the shared client', async () => {
  const channels: Channel[] = [];
  const client = Object.assign(new EventEmitter(), {
    sftp(callback: (error: Error | undefined, channel: SFTPWrapper) => void) {
      const channel = new Channel();
      channels.push(channel);
      callback(undefined, channel as unknown as SFTPWrapper);
    },
  });
  const owners: RemoteFileSystem[] = [];
  try {
    for (let index = 0; index < 20; index++) {
      owners.push(await RemoteFileSystem.open(client as unknown as Client));
    }
    assert.equal(client.listenerCount('close'), 1);
    client.emit('close');
    await Promise.all(owners.map(owner => owner.whenClosed));
    assert.deepEqual(await Promise.all(owners.map(owner => owner.dispose())), Array(20).fill(true));
    assert.ok(channels.every(channel => channel.ended === 0));
    assert.equal(client.listenerCount('close'), 0);
  } finally { await Promise.all(owners.map(owner => owner.dispose())); }
});

test('lost exclusive OPEN reports attempted temporary name without guessing ownership or replaying', async () => {
  const channel = new Channel();
  const fs = remote(channel);
  await assert.rejects(fs.createExclusive('/fixture/.owned-attempt.tmp'), error => {
    assert.equal((error as { code: string }).code, 'SFTP_CREATE_OUTCOME_UNKNOWN');
    assert.equal((error as { details: { possibleResidualPath: string } }).details.possibleResidualPath, '/fixture/.owned-attempt.tmp');
    return true;
  });
  assert.equal(channel.opens, 1);
  assert.equal(fs.effectUnknown, true);
  assert.equal(await fs.dispose(), true);
});

test('a timeout accounts for pending handle writes, without disabling another channel', async () => {
  const handle = Buffer.from('temporary');
  const changes: Array<[Buffer, number]> = [];
  const channel = Object.assign(new Channel(), {
    open(...args: unknown[]) {
      const done = args.at(-1) as (error: undefined, handle: Buffer) => void;
      done(undefined, handle);
    },
    fchmod(value: Buffer, mode: number) { changes.push([value, mode]); } // no ACK
  });
  const fs = remote(channel);
  const sibling = remote(new Channel());
  try {
    const output = await fs.createExclusive('/temp');
    await Promise.all([
      assert.rejects(fs.lstat('/pending'), { code: 'SFTP_REQUEST_TIMEOUT' }),
      assert.rejects(output.chmod!(0), { code: 'SFTP_REQUEST_TIMEOUT', details: { effectPossible: true } })
    ]);
    assert.deepEqual(changes, [[handle, 0]]);
    assert.equal(fs.effectUnknown, true);
    await assert.rejects(fs.checkCommit(false), { code: 'CONNECTION_LOST' });
    assert.equal(channel.probes.length, 0);
    await sibling.checkCommit(false);
    assert.equal(sibling.effectUnknown, false);
  } finally { await Promise.all([fs.dispose(), sibling.dispose()]); }
});

test('publication preflight uses identical names and caches each independent capability', async () => {
  const channel = new Channel();
  const fs = remote(channel);
  try {
    await fs.checkCommit(false);
    await fs.checkCommit(false);
    await fs.checkCommit(true);
    await fs.checkCommit(true);
    assert.equal(channel.probes.length, 2);
    for (const [from, to] of channel.probes) assert.equal(from, to);
    assert.deepEqual(channel.probes.map(probe => probe[2]), [false, true]);
    assert.equal(channel.opens, 0);
    assert.equal(fs.effectUnknown, false);
  } finally { await fs.dispose(); }
});

test('unadvertised and refused publication capabilities fail before mutation', async () => {
  for (const mode of ['unadvertised', 'refused']) {
    const channel = new Channel();
    channel.unsupported = mode === 'unadvertised';
    channel.denied = mode === 'refused';
    const fs = remote(channel);
    try {
      await assert.rejects(fs.checkCommit(false), { code: 'COMMIT_UNSUPPORTED' });
      await assert.rejects(fs.checkCommit(true), { code: 'COMMIT_UNSUPPORTED' });
      assert.equal(channel.opens, 0);
      assert.equal(fs.effectUnknown, false);
    } finally { await fs.dispose(); }
  }
});

test('handle READDIR EOF is normal exhaustion and still closes the directory handle', async () => {
  let reads = 0;
  let closes = 0;
  const channel = Object.assign(new EventEmitter(), {
    opendir(_path: string, callback: (error: undefined, handle: Buffer) => void) {
      callback(undefined, Buffer.alloc(4));
    },
    readdir(_handle: Buffer, callback: (error: Error | undefined, entries?: unknown[]) => void) {
      if (reads++ === 0) callback(undefined, [{ filename: '.' }, { filename: 'synthetic-item' }]);
      else callback(Object.assign(new Error('normal EOF'), { code: 1 }));
    },
    close(_handle: Buffer, callback: (error?: Error) => void) { closes++; callback(); },
    end() { queueMicrotask(() => channel.emit('close')); }
  });
  const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);
  try {
    const names: string[] = [];
    for await (const name of fs.entries('/synthetic')) names.push(name);
    assert.deepEqual(names, ['synthetic-item']);
    assert.equal(reads, 2);
    assert.equal(closes, 1);
  } finally { await fs.dispose(); }
});

class DirectoryChannel extends EventEmitter {
  reads = 0;
  closes = 0;
  emptyForever = false;

  constructor(private readonly batches: string[][]) {
    super();
  }

  opendir(_path: string, callback: (error: undefined, handle: Buffer) => void): void {
    callback(undefined, Buffer.alloc(4));
  }

  readdir(_handle: Buffer, callback: (error: Error | undefined, entries?: unknown[]) => void): void {
    this.reads++;
    const batch = this.batches.shift();
    if (batch !== undefined || this.emptyForever) {
      callback(undefined, (batch ?? []).map(filename => ({ filename })));
    } else {
      callback(Object.assign(new Error('normal EOF'), { code: 1 }));
    }
  }

  close(_handle: Buffer, callback: (error?: Error) => void): void {
    this.closes++;
    callback();
  }

  end(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

test('empty READDIR NAME batches do not end enumeration before protocol EOF', async () => {
  const channel = new DirectoryChannel([
    [],
    ['.', '..'],
    [],
    ['late.txt', '中文.txt'],
    [],
    ['last.txt']
  ]);
  const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);
  try {
    const names: string[] = [];
    for await (const name of fs.entries('/synthetic')) {
      names.push(name);
    }
    assert.deepEqual(names, ['late.txt', '中文.txt', 'last.txt']);
    assert.equal(channel.reads, 7);
    assert.equal(channel.closes, 1);
  } finally {
    await fs.dispose();
  }
});

test('unbounded empty READDIR replies fail explicitly instead of fabricating complete enumeration', async () => {
  const channel = new DirectoryChannel([]);
  channel.emptyForever = true;
  const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);
  try {
    await assert.rejects(async () => {
      for await (const _name of fs.entries('/synthetic')) {
        assert.fail('The fixture only returns empty NAME replies.');
      }
    }, { code: 'RESOURCE_LIMIT' });
    assert.equal(channel.reads, TRANSFER_LIMITS.entries + 1);
    assert.equal(channel.closes, 1);
  } finally {
    await fs.dispose();
  }
});

test('a nested READDIR timeout preserves its error and stops dispatch without claiming physical close', async () => {
  const channel = new DirectoryChannel([['sub'], ['sub']]);
  const reply = channel.readdir.bind(channel);
  channel.readdir = (handle, done) => {
    if (channel.reads < 2) reply(handle, done);
    else channel.reads++; // stall with three directory handles open
  };
  const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);
  let closed = false;
  void fs.whenClosed.then(() => { closed = true; });
  const walk = async (directory: string): Promise<void> => {
    for await (const child of fs.entries(directory)) await walk(directory + '/' + child);
  };
  try {
    await assert.rejects(walk('/tree'), { code: 'SFTP_REQUEST_TIMEOUT' });
    assert.equal(channel.reads, 3);
    assert.equal(channel.closes, 0);
    await assert.rejects(fs.lstat('/tree'), { code: 'CONNECTION_LOST' });
    assert.equal(fs.effectUnknown, false);
    assert.equal(closed, false);
  } finally { await fs.dispose(); }
  assert.equal(closed, true);
});

test('disposing during directory enumeration rejects its pending read without dispatching a new handle close', async () => {
  const channel = new DirectoryChannel([[]]);
  channel.readdir = (_handle, _callback): void => {
    channel.reads++;
    // Keep READDIR pending until the owning SFTP channel is disposed.
  };
  const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);
  const iterator = fs.entries('/synthetic')[Symbol.asyncIterator]();
  const pending = iterator.next();
  await sleep(0);
  assert.equal(channel.reads, 1);
  const observedFailure = assert.rejects(pending, { code: 'CONNECTION_LOST' });
  assert.equal(await fs.dispose(), true);
  await observedFailure;
  assert.equal(channel.closes, 0);
});

test('callback failure before close preserves uncertain WRITE; numeric STATUS stays distinct', async () => {
  for (const protocolStatus of [false, true]) {
    const channel = Object.assign(new EventEmitter(), {
      open(...args: unknown[]) {
        const callback = args.at(-1) as (error: undefined, handle: Buffer) => void;
        callback(undefined, Buffer.alloc(4));
      },
      write(...args: unknown[]) {
        const callback = args.at(-1) as (error: Error) => void;
        const error = protocolStatus
          ? Object.assign(new Error('synthetic server failure'), { code: 4 })
          : new Error('synthetic no-response callback before close');
        queueMicrotask(() => callback(error));
      },
      end() { queueMicrotask(() => channel.emit('close')); }
    });
    const fs = new RemoteFileSystem(channel as unknown as SFTPWrapper, 25, 25);
    try {
      const file = await fs.createExclusive('/synthetic/.temporary');
      await assert.rejects(file.write(Buffer.from('synthetic'), 9, 0), error => {
        assert.equal((error as { code: unknown }).code, protocolStatus ? 4 : 'SFTP_OUTCOME_UNKNOWN');
        return true;
      });
      assert.equal(fs.effectUnknown, !protocolStatus);
    } finally { await fs.dispose(); }
  }
});
