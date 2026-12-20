import { describe, expect, test } from 'bun:test';
import { QUORUM, quorumProvider } from './quorum.js';

const URLS = ['http://a', 'http://b', 'http://c'];
const CALL = { to: '0x0000000000000000000000000000000000000001', data: '0x' };

/** Fake endpoints: `head` per url, `answer` per url (undefined = down). No network. */
const fake = (spec: Record<string, { head: number; answer?: string }>) =>
  (async (url: string, init?: RequestInit) => {
    const s = spec[String(url)];
    const r = JSON.parse(String(init?.body ?? '{}'));
    if (!s || (r.method === 'eth_call' && s.answer === undefined))
      return new Response('', { status: 500 });
    const result =
      r.method === 'eth_chainId'
        ? '0x1'
        : r.method === 'eth_blockNumber'
          ? `0x${s.head.toString(16)}`
          : s.answer;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }));
  }) as unknown as typeof fetch;

const read = (spec: Parameters<typeof fake>[0], urls: readonly string[] = URLS) =>
  quorumProvider(1, { urls, fetch: fake(spec), timeout: 500 }).request({
    method: 'eth_call',
    params: [CALL],
  });

describe('quorumProvider', () => {
  test('two of three agreeing answers are taken; one endpoint down does not stop it', async () => {
    expect(QUORUM).toBe(2);
    expect(
      await read({
        'http://a': { head: 9, answer: '0x01' },
        'http://b': { head: 9, answer: '0x01' },
        'http://c': { head: 9 },
      }),
    ).toBe('0x01');
  });
  test('any disagreement refuses', async () => {
    await expect(
      read({
        'http://a': { head: 9, answer: '0x01' },
        'http://b': { head: 9, answer: '0x01' },
        'http://c': { head: 9, answer: '0x02' },
      }),
    ).rejects.toThrow(/disagree/);
  });
  test('fewer than two answers refuses; none answering refuses', async () => {
    await expect(
      read({
        'http://a': { head: 9, answer: '0x01' },
        'http://b': { head: 9 },
        'http://c': { head: 9 },
      }),
    ).rejects.toThrow(/too few answers/);
    await expect(read({})).rejects.toThrow(/heads unavailable/);
  });
  test('a lone high head cannot pull the read past what two endpoints hold', async () => {
    const seen: string[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      const r = JSON.parse(String(init?.body ?? '{}'));
      if (r.method === 'eth_call') seen.push(r.params[1]);
      const head = url === 'http://c' ? 1000 : 9;
      const result =
        r.method === 'eth_chainId'
          ? '0x1'
          : r.method === 'eth_blockNumber'
            ? `0x${head.toString(16)}`
            : '0x01';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }));
    }) as unknown as typeof fetch;
    await quorumProvider(1, { urls: URLS, fetch: f }).request({
      method: 'eth_call',
      params: [CALL],
    });
    expect(new Set(seen)).toEqual(new Set(['0x9']));
  });
  test('a chain with fewer than two endpoints, and non-eth_call methods, refuse', async () => {
    expect(() => quorumProvider(1, { urls: ['http://a'] })).toThrow(/fewer than 2/);
    await expect(
      quorumProvider(1, { urls: URLS, fetch: fake({}) }).request({ method: 'eth_getBalance' }),
    ).rejects.toThrow(/eth_call only/);
  });
});
