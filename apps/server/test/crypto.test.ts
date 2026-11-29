import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPrimaryTokenTarget } from '../src/crypto/extractor.js';
import { fetchDexscreenerSnapshot } from '../src/crypto/dexscreener.js';

test('extractPrimaryTokenTarget prioritizes Dexscreener URL over raw CAs in recap messages', () => {
  const msg = `Daily watchlist:
  First CA: 0x1111111111111111111111111111111111111111
  Main play: https://dexscreener.com/solana/7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU
  Dev wallet: 0x2222222222222222222222222222222222222222`;

  const target = extractPrimaryTokenTarget(msg);
  assert.deepEqual(target, {
    kind: 'pair',
    chainHint: 'solana',
    address: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
  });
});

test('extractPrimaryTokenTarget picks first EVM or Solana CA when no Dexscreener URL exists', () => {
  const evmMsg = `Check 0xAbCdEf1234567890123456789012345678901234 vs 0x9999999999999999999999999999999999999999`;
  assert.deepEqual(extractPrimaryTokenTarget(evmMsg), {
    kind: 'token',
    chainHint: null,
    address: '0xAbCdEf1234567890123456789012345678901234',
  });

  const solMsg = `Pump call: So11111111111111111111111111111111111111112 looks active`;
  assert.deepEqual(extractPrimaryTokenTarget(solMsg), {
    kind: 'token',
    chainHint: 'solana',
    address: 'So11111111111111111111111111111111111111112',
  });
});

test('extractPrimaryTokenTarget rejects URLs, all-lowercase words, base64 +/=, and non-token Dexscreener pages', () => {
  assert.equal(
    extractPrimaryTokenTarget('Read https://example.com/posts/abcdefghijklmnopqrstuvwxyz1234567890'),
    null
  );
  assert.equal(
    extractPrimaryTokenTarget('superlonglowercaseidentifierwithoutmixedcasecharacters'),
    null
  );
  assert.equal(
    extractPrimaryTokenTarget('Token AbCd1234EfGh5678IjKl9012MnOp3456QrSt== and XyZa1234BcDe5678FgHi9012JkLm3456NoPq/rSt'),
    null
  );
  assert.equal(
    extractPrimaryTokenTarget('Browse https://dexscreener.com/new-pairs/solana for plays'),
    null
  );
  assert.equal(extractPrimaryTokenTarget('No token mentioned here at all!'), null);
});

test('fetchDexscreenerSnapshot picks highest-liquidity pair, handles empty pairs, and retries 429', async () => {
  let calls = 0;
  const multiPairPayload = {
    pairs: [
      {
        chainId: 'solana',
        dexId: 'raydium',
        url: 'https://dexscreener.com/solana/pairlow',
        pairAddress: 'pairlow',
        baseToken: { address: 'mint1', name: 'Meme', symbol: 'MEME' },
        quoteToken: { address: 'sol', name: 'Solana', symbol: 'SOL' },
        priceUsd: '0.001',
        txns: { m5: { buys: 1, sells: 1 }, h1: { buys: 5, sells: 2 }, h24: { buys: 20, sells: 10 } },
        volume: { m5: 100, h1: 500, h24: 2000 },
        priceChange: { m5: 1, h1: 5, h6: 10, h24: 20 },
        liquidity: { usd: 5000 },
        fdv: 100000,
        marketCap: 100000,
        pairCreatedAt: 1700000000000,
      },
      {
        chainId: 'solana',
        dexId: 'orca',
        url: 'https://dexscreener.com/solana/pairhigh',
        pairAddress: 'pairhigh',
        baseToken: { address: 'mint1', name: 'Meme', symbol: 'MEME' },
        quoteToken: { address: 'usdc', name: 'USDC', symbol: 'USDC' },
        priceUsd: '0.0012',
        txns: { m5: { buys: 10, sells: 4 }, h1: { buys: 60, sells: 20 }, h24: { buys: 300, sells: 120 } },
        volume: { m5: 5000, h1: 40000, h24: 250000 },
        priceChange: { m5: 4, h1: 18, h6: 30, h24: 85 },
        liquidity: { usd: 85000 },
        fdv: 1200000,
        marketCap: 950000,
        pairCreatedAt: 1700000000000,
        info: {
          websites: [{ url: 'https://meme.xyz' }],
          socials: [{ type: 'twitter', url: 'https://x.com/meme' }],
        },
      },
    ],
  };

  const snap = await fetchDexscreenerSnapshot(
    { kind: 'token', chainHint: 'solana', address: 'mint1' },
    async () => {
      calls++;
      if (calls === 1) return new Response('Rate limited', { status: 429 });
      return new Response(JSON.stringify(multiPairPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  );
  assert.equal(calls, 2);
  assert.ok(snap);
  assert.equal(snap.pairAddress, 'pairhigh');
  assert.equal(snap.liquidityUsd, 85000);
  assert.equal(snap.pairCount, 2);
  assert.deepEqual(snap.websites, ['https://meme.xyz']);
  assert.deepEqual(snap.socials, [{ type: 'twitter', url: 'https://x.com/meme' }]);

  const empty = await fetchDexscreenerSnapshot(
    { kind: 'token', chainHint: null, address: '0x0000000000000000000000000000000000000000' },
    async () => new Response(JSON.stringify({ pairs: null }), { status: 200 })
  );
  assert.equal(empty, null);
});
