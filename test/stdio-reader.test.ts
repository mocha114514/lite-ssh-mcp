import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeMessage } from '@modelcontextprotocol/server';
import { StdioReader } from '../src/mcp/stdio-reader.js';

test('F15 fragmented UTF-8 and CRLF wait for LF; bad lines consume only themselves', () => {
  const reader = new StdioReader();
  const request = { jsonrpc: '2.0' as const, id: '片😀', method: 'ping' };
  const notification = { jsonrpc: '2.0' as const, method: 'notifications/initialized' };

  for (const byte of Buffer.from(JSON.stringify(request) + '\r')) {
    reader.append(Buffer.from([byte]));
    assert.equal(reader.readMessage(), null);
  }
  reader.append(Buffer.from('\n\n{}\n' + serializeMessage(notification) + 'partial'));
  assert.deepEqual(reader.readMessage(), request);
  assert.throws(() => reader.readMessage(), SyntaxError); // Empty line.
  assert.throws(() => reader.readMessage()); // Valid JSON, invalid JSON-RPC.
  assert.deepEqual(reader.readMessage(), notification);
  assert.equal(reader.readMessage(), null);
});

test('F15 the 10 MiB limit counts unread bytes across chunks and overflow clears the reader', () => {
  const reader = new StdioReader();
  const message = { jsonrpc: '2.0' as const, id: 0, result: {} };
  const frame = serializeMessage(message);

  // The consumed frame is no longer charged, but the trailing byte is.
  reader.append(Buffer.from(frame + '{'));
  assert.deepEqual(reader.readMessage(), message);
  assert.equal(reader.readMessage(), null);
  reader.append(Buffer.alloc(10 * 1024 * 1024 - 1, 0x20));
  assert.equal(reader.readMessage(), null);
  assert.throws(() => reader.append(Buffer.from('\n')), RangeError);

  reader.append(Buffer.from(frame));
  assert.deepEqual(reader.readMessage(), message);
  assert.equal(reader.readMessage(), null);
});
