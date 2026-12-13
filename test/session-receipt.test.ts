import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { FileHandle } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { Client } from 'ssh2';
import { ReadableRecorder } from '../src/cache/recorder.js';
import { encodeMarkerOsc } from '../src/shell/protocol.js';
import { TerminalSession } from '../src/terminal/session.js';
import { createShellMarkers } from './helpers/shell-markers.js';

/** No socket or loopback echo. Only the test supplies incoming PTY bytes. */
class ReceiptChannel extends PassThrough {
  readonly stderr = new PassThrough();
  nonce = '';

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    const packet = chunk.toString('utf8');
    if (!this.nonce) {
      this.nonce = /LSSH;([^;]+);STTY/.exec(packet)![1]!;
      queueMicrotask(() => this.feed(
        encodeMarkerOsc(this.nonce, 'STTY;0:0') + encodeMarkerOsc(this.nonce, 'PROBE;bash')
      ));
    } else if (packet.includes('__lssh_')) {
      queueMicrotask(() => this.feed(encodeMarkerOsc(this.nonce, 'READY;bash')));
    } else {
      this.emit('handoff', packet);
    }
    done();
  }

  feed(bytes: string): void {
    // emit is synchronous: attach has accepted the entire chunk when this
    // returns. push() alone could leave it unread on a paused stream.
    assert.equal(this.emit('data', Buffer.from(bytes)), true);
  }

  close(): void { this.end(); this.stderr.end(); this.emit('close'); }
}

async function fixture(t: TestContext) {
  const channel = new ReceiptChannel();
  const identity = { ip: '192.0.2.1', port: 22, username: 'mock', codename: 'receipt' };
  let closed = false;
  let releases = 0;
  const handle = {
    write: async (buffer: Buffer, _offset: number, length: number) => ({ buffer, bytesWritten: length }),
    close: async () => { closed = true; },
  } as unknown as FileHandle;
  const recorder = await ReadableRecorder.createWithHandle(handle, 'receipt-memory-only', identity);
  const close = recorder.close.bind(recorder);
  recorder.close = () => close({ remove: false }); // No filesystem object was acquired.
  const session = await TerminalSession.open({
    target: identity,
    client: { shell: (_window: unknown, ready: (error: null, stream: ReceiptChannel) => void) => ready(null, channel) } as unknown as Client,
    release: async () => { releases++; },
  }, identity, { recorder, writeWaitMs: 1200 });
  t.after(async () => {
    const result = await session.close();
    assert.equal(result.remoteChannelCleanupConfirmed, true);
    assert.equal(result.cacheMayBeIncomplete, undefined);
    assert.equal(closed, true);
    assert.equal(releases, 1);
  });

  const submit = async (input: string | string[], signal?: AbortSignal) => {
    const lines = typeof input === 'string' ? [input] : input;
    const sent = once(channel, 'handoff');
    const reply = session.write(lines.flatMap(text => [
      { type: 'text' as const, text }, { type: 'key' as const, key: 'ENTER' },
    ]), signal);
    assert.deepEqual(await sent, [lines.join('\r') + '\r']);
    return { reply };
  };
  // Read-only witnesses: check the real parser has not reached the old
  // boundary even after the new packet entered _write. No parser or timer stub.
  const wire = session as unknown as { nextWireSequence: number; activeWireSequence?: number };
  const feed = (bytes: string) => channel.feed(bytes);
  return { session, submit, feed, wire, ...createShellMarkers(channel.nonce) };
}

async function afterForeground(t: TestContext, text: string) {
  const f = await fixture(t);
  const first = await f.submit('sleep 1');
  f.feed(f.begin() + 'running\r\n');
  await f.session.read();
  const queued = await f.submit(text);
  f.feed('done\r\n' + f.end(0));
  const r1 = await first.reply;
  assert.deepEqual([r1.state, r1.round, r1.exitCode], ['command_completed', 'R1', 0]);
  assert.equal((await queued.reply).state, 'screen_updated');
  return f;
}

for (const variant of ['complete', 'end-only', 'split-data', 'split-4096', 'already-parsed']) {
  test(`local receipt: B cannot claim A (${variant})`, { timeout: 10_000 }, async t => {
    const syntax = variant === 'end-only' || variant === 'split-4096';
    const f = await afterForeground(t, syntax ? ')' : 'printf A; false');
    const body = syntax ? 'syntax A\r\n' : 'A\r\n';
    let bytes = syntax ? body + f.end(2) : f.begin() + body + f.end(1);
    if (variant === 'split-data') {
      f.feed(bytes.slice(0, 17));
      await f.session.read(); // Leave the OSC incomplete inside the real parser.
      bytes = bytes.slice(17);
    } else if (variant === 'split-4096') {
      bytes = '\0'.repeat(4096 - body.length - 17) + bytes; // END spans two internal slices.
    }
    f.feed(bytes);
    if (variant === 'already-parsed') await f.session.read();
    const b = await f.submit('printf B');
    assert.equal(f.wire.nextWireSequence, variant === 'already-parsed' ? 3 : 2);
    assert.equal(f.wire.activeWireSequence, undefined);
    const old = (await f.session.read()).lastCompletedRound as Record<string, unknown>;
    assert.deepEqual([old.round, old.commandStarted, old.exitCode, old.output],
      ['R2', !syntax, syntax ? 2 : 1, syntax ? 'syntax A\n' : 'A\n']);
    f.feed(f.begin() + 'B\r\n' + f.end(0));
    const result = await b.reply;
    assert.deepEqual([result.state, result.round, result.exitCode, result.output],
      ['command_completed', 'R3', 0, 'B\n']);
  });
}

test('local receipt: BEGIN before B, END after B cannot bind B or forward stdin credit', { timeout: 10_000 }, async t => {
  const f = await afterForeground(t, 'printf A; false');
  f.feed(f.begin());
  const b = await f.submit('stdin');
  assert.equal(f.wire.activeWireSequence, undefined);
  f.feed('A\r\n' + f.end(1));
  const old = (await f.session.read()).lastCompletedRound as Record<string, unknown>;
  assert.deepEqual([old.round, old.exitCode, old.output], ['R2', 1, 'A\n']);
  const next = await f.submit('printf next');
  f.feed(f.begin() + 'next\r\n' + f.end(7));
  const result = await next.reply;
  assert.deepEqual([result.state, result.round, result.exitCode], ['command_completed', 'R3', 7]);
  const stdin = await b.reply;
  assert.equal(stdin.inputHandled, 'unknown');
  assert.equal(stdin.round, undefined);
  assert.equal(stdin.exitCode, undefined);
  assert.equal((await f.session.read()).completionOwnership, undefined);
});

test('local receipt: foreground input during a queued BEGIN preserves the original writer', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const first = await f.submit('read value');
  f.feed(f.begin() + 'prompt\r\n');
  const input = await f.submit('answer');
  assert.equal(f.wire.activeWireSequence, undefined);
  assert.equal((await input.reply).state, 'screen_updated');
  f.feed('finished\r\n' + f.end(4));
  const result = await first.reply;
  assert.deepEqual([result.state, result.round, result.exitCode, result.output],
    ['command_completed', 'R1', 4, 'prompt\nfinished\n']);
  const next = await f.submit('printf next');
  f.feed(f.begin() + 'next\r\n' + f.end(0));
  assert.equal((await next.reply).round, 'R2');
});

test('local receipt: an older screen change cannot retire the second of two queued writers', { timeout: 10_000 }, async t => {
  const f = await afterForeground(t, 'printf A');
  f.feed(f.begin() + 'A\r\n' + f.end(2));
  const b = await f.submit('printf B');
  const c = await f.submit('printf C');
  assert.equal(f.wire.nextWireSequence, 2, 'both packets preceded parsing A');
  const a = (await f.session.read()).lastCompletedRound as Record<string, unknown>;
  assert.deepEqual([a.round, a.exitCode, a.output], ['R2', 2, 'A\n']);
  // Let observers released by the old frame finish before supplying new data.
  await new Promise<void>(resolve => setImmediate(resolve));
  f.feed(f.begin() + 'B\r\n' + f.end(3) + f.begin() + 'C\r\n' + f.end(4));
  const replies = await Promise.all([b.reply, c.reply]);
  const d = await f.submit('printf D');
  f.feed(f.begin() + 'D\r\n' + f.end(5));
  assert.deepEqual([...replies, await d.reply].map(r => [r.state, r.round, r.exitCode, r.output]), [
    ['command_completed', 'R3', 3, 'B\n'],
    ['command_completed', 'R4', 4, 'C\n'],
    ['command_completed', 'R5', 5, 'D\n'],
  ]);
});

for (const mode of ['two-line batch', 'cancelled answer']) {
  test(`local receipt: ${mode} before parsing BEGIN remains foreground input`, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const batch = mode === 'two-line batch';
    const a = await f.submit(batch ? 'read a; read b; read c' : 'read value');
    f.feed(f.begin() + 'prompt\r\n');
    const controller = new AbortController();
    const b = await f.submit(batch ? ['one', 'two'] : 'answer', controller.signal);
    assert.equal(f.wire.activeWireSequence, undefined);
    if (!batch) controller.abort();
    const input = await b.reply;
    assert.equal(input.inputSent, true);
    if (batch) assert.equal(input.state, 'screen_updated');
    else assert.equal(input.observationCancelled, true);
    await f.session.read();
    assert.equal(f.wire.activeWireSequence, 1);
    const third = batch ? await f.submit('three') : undefined;
    f.feed('accepted\r\n' + f.end(6));
    const result = await a.reply;
    assert.deepEqual([result.state, result.round, result.exitCode, result.output],
      ['command_completed', 'R1', 6, 'prompt\naccepted\n']);
    if (third) assert.equal((await third.reply).inputHandled, 'unknown');
    const next = await f.submit('printf D');
    f.feed(f.begin() + 'D\r\n' + f.end(7));
    const d = await next.reply;
    assert.deepEqual([d.state, d.round, d.exitCode, d.output], ['command_completed', 'R2', 7, 'D\n']);
    assert.equal((await f.session.read()).completionOwnership, undefined);
  });
}

test('local receipt: an expired B reservation cannot poison ownership after its factual round', { timeout: 10_000 }, async t => {
  const f = await afterForeground(t, ')');
  f.feed(f.end(2));
  const b = await f.submit('printf B');
  assert.equal((await b.reply).state, 'pending');
  f.feed(f.begin() + 'B\r\n' + f.end(0));
  const old = (await f.session.read()).lastCompletedRound as Record<string, unknown>;
  assert.deepEqual([old.round, old.exitCode, old.output], ['R3', 0, 'B\n']);
  const next = await f.submit('printf next');
  f.feed(f.begin() + 'next\r\n' + f.end(3));
  const result = await next.reply;
  assert.deepEqual([result.state, result.round, result.exitCode], ['command_completed', 'R4', 3]);
});
