import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rpcFor } from '../src/chain.mjs';

// Catches 13 Dec 2026: one dropped RPC connection ("fetch failed", UND_ERR_SOCKET) failed the b-029 preflight's pay_to read.
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } });
const fake = (fails) => { const seen = []; return { seen, transport: async (req) => { seen.push(req.payload.method); if (seen.length <= fails) throw dropped(); return { jsonrpc: '2.0', id: req.payload.id, result: 7 }; } }; };

test('a read survives two dropped connections', async () => {
  const f = fake(2);
  assert.equal(await rpcFor('http://x', { transport: f.transport, waitMs: 0 }).getBlockHeight().send(), 7n);
  assert.deepEqual(f.seen, ['getBlockHeight', 'getBlockHeight', 'getBlockHeight']);
});

test('a read still fails after three drops, and a send is never resent', async () => {
  await assert.rejects(rpcFor('http://x', { transport: fake(3).transport, waitMs: 0 }).getBlockHeight().send(), /fetch failed/);
  const f = fake(1);
  await assert.rejects(rpcFor('http://x', { transport: f.transport, waitMs: 0 }).sendTransaction('AQ==', { encoding: 'base64' }).send(), /fetch failed/);
  assert.deepEqual(f.seen, ['sendTransaction']);
});
