import { afterEach, describe, expect, test } from 'bun:test';
import { privateKeyProvider, privateKeyToAddress } from './client';
import { ethCall } from './rpc';
import { send } from './send';
import {
  RpcNetworkError,
  RpcRateLimitError,
  RpcRevertError,
  RpcTimeoutError,
  httpTransport,
} from './transport';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// JSON-RPC request as sent over the wire (plus mock escape hatches `__override`/`__status`).
interface MockRequest {
  id?: number;
  method?: string;
  params?: unknown[];
  __override?: unknown;
  __status?: number;
  json?: unknown;
}
type MockBody = MockRequest | MockRequest[];

// bun-types' fetch carries an extra required member (preconnect); every mock below matches the
// real call surface, so one typed install point bridges them onto globalThis.fetch.
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const useFetch = (mockFetch: FetchLike): void => {
  globalThis.fetch = mockFetch as FetchLike & typeof fetch;
};

// Mock fetch. `handler(url, body)` returns a { __status, json } raw response or undefined
// (default echo). Returns real Response objects, so it types as a plain fetch replacement.
function mock(
  handler: (url: string, body: MockBody) => { __status: number; json?: unknown } | undefined,
) {
  const calls: { url: string; body: MockBody }[] = [];
  useFetch(async (url, init) => {
    const body = JSON.parse(String(init?.body)) as MockBody;
    // The one-time eth_chainId attestation is not a read; only reads are counted.
    if (Array.isArray(body) || body.method !== 'eth_chainId')
      calls.push({ url: String(url), body });
    const out = handler(String(url), body);
    if (out?.__status)
      return new Response(JSON.stringify(out.json ?? null), {
        status: out.__status,
        statusText: 'x',
      });
    // default: the attestation probe answers as chain 1; every other method echoes 0x<method>
    const respond = (r: MockRequest) =>
      r.__override ?? {
        jsonrpc: '2.0',
        id: r.id,
        result: r.method === 'eth_chainId' ? '0x1' : `0x${r.method}`,
      };
    const json = Array.isArray(body)
      ? body.map(respond)
      : (handler(String(url), body)?.json ?? respond(body));
    return new Response(JSON.stringify(json), { status: 200, statusText: 'OK' });
  });
  return calls;
}

const jsonBody = (init?: RequestInit): MockBody => JSON.parse(String(init?.body)) as MockBody;
const ok = (body: MockRequest, result = '0xok'): Response =>
  new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: body.method === 'eth_chainId' ? '0x1' : result,
    }),
    { status: 200 },
  );

describe('httpTransport batching', () => {
  test('coalesces same-tick requests into one HTTP batch', async () => {
    const calls = mock(() => undefined);
    const p = httpTransport('http://rpc');
    const [a, b] = await Promise.all([
      p.request({ method: 'eth_call', params: [{ to: '0x1', data: '0xaa' }, 'latest'] }),
      p.request({ method: 'eth_call', params: [{ to: '0x2', data: '0xbb' }, 'latest'] }),
    ]);
    expect(calls.length).toBe(1); // one round-trip for two calls
    expect(Array.isArray(calls[0].body)).toBe(true);
    expect((calls[0].body as MockRequest[]).length).toBe(2);
    expect(a).toBe('0xeth_call');
    expect(b).toBe('0xeth_call');
  });

  test('dedupes identical concurrent reads', async () => {
    const calls = mock(() => undefined);
    const p = httpTransport('http://rpc');
    const params = [{ to: '0x1', data: '0xaa' }, 'latest'];
    const [a, b] = await Promise.all([
      p.request({ method: 'eth_call', params }),
      p.request({ method: 'eth_call', params }),
    ]);
    expect(calls.length).toBe(1);
    expect(Array.isArray(calls[0].body)).toBe(false); // deduped to a single request
    expect((calls[0].body as MockRequest).method).toBe('eth_call');
    expect(a).toBe(b);
  });
});

describe('httpTransport resilience', () => {
  test('fails over to next endpoint on network error', async () => {
    let hits = 0;
    useFetch(async (url, init) => {
      hits++;
      if (String(url).includes('bad')) throw new TypeError('boom');
      return ok(jsonBody(init) as MockRequest);
    });
    const p = httpTransport(['http://bad', 'http://good'], { retryDelay: 1 });
    const r = await p.request({ method: 'eth_call', params: [] });
    expect(r).toBe('0xok');
    expect(hits).toBeGreaterThanOrEqual(2); // bad then good
  });

  test('retries on 429 rate limit', async () => {
    let n = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      if (n++ === 0) return new Response(null, { status: 429, statusText: 'Too Many' });
      return ok(body);
    });
    const p = httpTransport('http://rpc', { retryDelay: 1 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    expect(n).toBe(2);
  });

  // HTTP 200 carrying a node-overload error (Monad: thread pool queue full) is retried like a 429.
  const overload = (id?: number) =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: 'failure to submit eth_call to thread pool: queue size exceeded',
        },
      }),
      { status: 200 },
    );

  test('retries an in-band node overload on a read', async () => {
    let n = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      return n++ === 0 ? overload(body.id) : ok(body);
    });
    const p = httpTransport('http://rpc', { retryDelay: 1 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    expect(n).toBe(2);
  });

  test('a persistent in-band overload surfaces RpcRateLimitError after the retries', async () => {
    let n = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      n++;
      return overload(body.id);
    });
    const p = httpTransport('http://rpc', { retryDelay: 1, retries: 2 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toBeInstanceOf(
      RpcRateLimitError,
    );
    expect(n).toBe(3);
  });

  test('a send answered with an in-band overload is never re-posted', async () => {
    let n = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      n++;
      return overload(body.id);
    });
    const p = httpTransport('http://rpc', { retryDelay: 1 });
    await expect(
      p.request({ method: 'eth_sendRawTransaction', params: ['0x00'] }),
    ).rejects.toBeInstanceOf(RpcRateLimitError);
    expect(n).toBe(1);
  });

  test('a batch answered with one top-level error rejects every request', async () => {
    useFetch(async (_url, init) => {
      const body = jsonBody(init);
      if (!Array.isArray(body) && body.method === 'eth_chainId') return ok(body);
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'bad batch' } }),
        { status: 200 },
      );
    });
    const p = httpTransport('http://rpc', { retryDelay: 1 });
    const rs = await Promise.allSettled([
      p.request({ method: 'eth_getBalance', params: ['0x1'] }),
      p.request({ method: 'eth_getBalance', params: ['0x2'] }),
      p.request({ method: 'eth_getBalance', params: ['0x3'] }),
    ]);
    expect(rs.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  test('a batch overload on one element is retried, every read resolves', async () => {
    let n = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init);
      if (!Array.isArray(body)) return ok(body);
      const first = n++ === 0;
      return new Response(
        JSON.stringify(
          body.map((r, k) =>
            first && k === 1
              ? {
                  jsonrpc: '2.0',
                  id: r.id,
                  error: { code: -32603, message: 'queue size exceeded' },
                }
              : { jsonrpc: '2.0', id: r.id, result: '0xok' },
          ),
        ),
        { status: 200 },
      );
    });
    const p = httpTransport('http://rpc', { retryDelay: 1 });
    const rs = await Promise.all([
      p.request({ method: 'eth_getBalance', params: ['0x1'] }),
      p.request({ method: 'eth_getBalance', params: ['0x2'] }),
    ]);
    expect(rs).toEqual(['0xok', '0xok']);
    expect(n).toBe(2);
  });

  test('surfaces revert as RpcRevertError (not retried)', async () => {
    let n = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      n++;
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: 3, message: 'execution reverted' },
        }),
        { status: 200 },
      );
    });
    const p = httpTransport('http://rpc', { retryDelay: 1 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toBeInstanceOf(
      RpcRevertError,
    );
    expect(n).toBe(1); // reverts are deterministic, no retry
  });

  test('times out and rejects with RpcTimeoutError', async () => {
    useFetch((_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return Promise.resolve(ok(body));
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => {
          rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    });
    const p = httpTransport('http://rpc', { timeout: 5, retries: 0 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toBeInstanceOf(
      RpcTimeoutError,
    );
  });

  test('non-ok HTTP surfaces RpcNetworkError after retries', async () => {
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      return new Response(null, { status: 500, statusText: 'ISE' });
    });
    const p = httpTransport('http://rpc', { retries: 1, retryDelay: 1 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toBeInstanceOf(
      RpcNetworkError,
    );
  });
});

describe('httpTransport: a 400 is a verdict on the request', () => {
  test("is thrown once with the relay's reason, never retried", async () => {
    let reads = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      reads++;
      return new Response('{"error":"eth_getLogs spans at most 10000 blocks"}', { status: 400 });
    });
    const p = httpTransport('http://rpc', { retries: 3, retryDelay: 1 });
    await expect(p.request({ method: 'eth_getLogs', params: [] })).rejects.toThrow(/spans at most/);
    expect(reads).toBe(1);
  });
});

// R4C-7: the 400 body was read uncapped.
describe('httpTransport caps a 400 body', () => {
  test('an endless 400 stream is cancelled at the cap and still a 400 verdict', async () => {
    let pulled = 0;
    let cancelled = false;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled += 1024;
          c.enqueue(new Uint8Array(1024).fill(120));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 400 });
    });
    const p = httpTransport('http://rpc', { retries: 3, retryDelay: 1 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toThrow(/HTTP 400/);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(64 * 1024);
  });
});

// R3C-1 review: a hostile endpoint streaming an endless body grew the caller's heap unbounded.
describe('httpTransport caps the response body', () => {
  test('a body over maxResponseBytes is refused once, never retried', async () => {
    let reads = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') return ok(body);
      reads++;
      return ok(body, `0x${'ab'.repeat(4096)}`);
    });
    const p = httpTransport('http://rpc', { retries: 3, retryDelay: 1, maxResponseBytes: 1024 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toThrow(/over 1024 bytes/);
    expect(reads).toBe(1);
    const roomy = httpTransport('http://rpc', { retryDelay: 1, maxResponseBytes: 1 << 20 });
    expect(await roomy.request({ method: 'eth_call', params: [] })).toBe(`0x${'ab'.repeat(4096)}`);
  });
});

describe('httpTransport rotates steady-state reads across endpoints', () => {
  test('consecutive reads walk the ring instead of pinning the first', async () => {
    const { reads } = ((): { reads: string[] } => {
      const reads: string[] = [];
      useFetch(async (url, init) => {
        const body = jsonBody(init) as MockRequest;
        if (body.method === 'eth_chainId') return ok(body);
        reads.push(String(url));
        return ok(body);
      });
      return { reads };
    })();
    const p = httpTransport(['http://a', 'http://b', 'http://c'], {
      chainId: 1,
      retryDelay: 1,
      batch: false,
    });
    for (let i = 0; i < 4; i++) await p.request({ method: 'eth_call', params: [`0x${i}`] });
    // distinct params defeat inflight dedupe; each post starts at the next endpoint
    expect(reads).toEqual(['http://a', 'http://b', 'http://c', 'http://a']);
  });

  test('rotation survives an eviction mid-ring', async () => {
    const reads: string[] = [];
    useFetch(async (url, init) => {
      const body = jsonBody(init) as MockRequest;
      const u = String(url);
      if (body.method === 'eth_chainId')
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: u === 'http://evil' ? '0x64' : '0x1',
          }),
          { status: 200 },
        );
      reads.push(u);
      return ok(body);
    });
    const p = httpTransport(['http://a', 'http://evil', 'http://b'], {
      chainId: 1,
      retryDelay: 1,
      batch: false,
    });
    for (let i = 0; i < 3; i++) await p.request({ method: 'eth_call', params: [`0x${i}`] });
    expect(reads).toEqual(['http://a', 'http://b', 'http://a']); // evil attested, evicted, never read
    expect(reads).not.toContain('http://evil');
  });
});

describe('httpTransport never rotates a send or the nonce read', () => {
  test('sends and eth_getTransactionCount start at the primary', async () => {
    const seen: [string, string][] = [];
    useFetch(async (url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method !== 'eth_chainId') seen.push([String(body.method), String(url)]);
      return ok(body);
    });
    const p = httpTransport(['http://a', 'http://b'], { chainId: 1, retryDelay: 1, batch: false });
    await p.request({ method: 'eth_call', params: ['0x1'] });
    await p.request({ method: 'eth_getTransactionCount', params: ['0xabc', 'pending'] });
    await p.request({ method: 'eth_sendRawTransaction', params: ['0xdead'] });
    await p.request({ method: 'eth_call', params: ['0x2'] });
    expect(seen).toEqual([
      ['eth_call', 'http://a'],
      ['eth_getTransactionCount', 'http://a'],
      ['eth_sendRawTransaction', 'http://a'],
      ['eth_call', 'http://b'],
    ]);
  });
});

describe('httpTransport attests every endpoint before its first use', () => {
  // A public RPC URL has no identity. `res.ok` was the whole test, so an endpoint re-pointed at
  // another network (or a gateway answering 200 with a JSON-RPC error) read as healthy and then
  // answered every read as truth. Now each endpoint answers eth_chainId ONCE before it is used.
  const byUrl = (chainOf: Record<string, string>) => {
    const probes: string[] = [];
    const reads: string[] = [];
    useFetch(async (url, init) => {
      const body = jsonBody(init) as MockRequest;
      const u = String(url);
      if (body.method === 'eth_chainId') {
        probes.push(u);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: chainOf[u] }), {
          status: 200,
        });
      }
      reads.push(u);
      return ok(body);
    });
    return { probes, reads };
  };

  test('an endpoint on the wrong chain is evicted, never read from', async () => {
    const { probes, reads } = byUrl({ 'http://wrong': '0x64', 'http://right': '0x1' });
    const p = httpTransport(['http://wrong', 'http://right'], { chainId: 1, retryDelay: 1 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    expect(await p.request({ method: 'eth_blockNumber', params: [] })).toBe('0xok');
    expect(reads).toEqual(['http://right', 'http://right']);
    expect(probes.filter((u) => u === 'http://wrong').length).toBe(1); // evicted, not re-probed
    expect(probes.filter((u) => u === 'http://right').length).toBe(1); // attested once, cached
  });

  test('concurrent posts sharing one failed verdict evict the wrong endpoint once', async () => {
    // Both posts await the same cached probe and both see false; the second `indexOf` is -1 and
    // `splice(-1, 1)` used to evict the LAST endpoint, the healthy one, bricking the ring.
    const { reads } = byUrl({ 'http://wrong': '0x64', 'http://good': '0x1' });
    const p = httpTransport(['http://wrong', 'http://good'], {
      chainId: 1,
      retryDelay: 1,
      batch: false,
    });
    const rs = await Promise.all([
      p.request({ method: 'eth_call', params: ['a'] }),
      p.request({ method: 'eth_call', params: ['b'] }),
    ]);
    expect(rs).toEqual(['0xok', '0xok']);
    expect(reads).toEqual(['http://good', 'http://good']);
  });

  test('a wrong-chain verdict costs neither an attempt nor a backoff', async () => {
    // The eviction used to throw into the retry loop: one of `retries` burnt and the backoff
    // slept on a deterministic answer. retries: 0 means the read lives only if the verdict is free.
    const { reads } = byUrl({ 'http://wrong': '0x64', 'http://right': '0x1' });
    const p = httpTransport(['http://wrong', 'http://right'], { chainId: 1, retries: 0 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    expect(reads).toEqual(['http://right']);
  });

  test('no chainId given: the first attested endpoint pins the ring', async () => {
    const { reads } = byUrl({ 'http://a': '0x1', 'http://b': '0x64' });
    const p = httpTransport(['http://a', 'http://b'], { retryDelay: 1 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    // Force the ring past `a`: dedupe is keyed on params, so a second distinct read lands on
    // `b` only through failover, which the fallback below simulates by making `a` fail.
    useFetch(async (url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (String(url) === 'http://a') throw new TypeError('down');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x64' }), {
        status: 200,
      });
    });
    await expect(p.request({ method: 'eth_call', params: ['x'] })).rejects.toBeInstanceOf(
      RpcNetworkError,
    );
    expect(reads).toEqual(['http://a']); // b answered as chain 100 and was never read from
  });

  test('a probe that fails as transport is retried, not cached as a verdict', async () => {
    let probes = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId' && probes++ === 0)
        return new Response(null, { status: 500, statusText: 'ISE' });
      return ok(body);
    });
    const p = httpTransport('http://rpc', { chainId: 1, retryDelay: 1 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    expect(probes).toBe(2);
  });

  test('a private-key client pins its transport to expectedChainId', async () => {
    // Signing checked the chain at the preimage; reads went through unchecked.
    byUrl({ 'http://x': '0x64' });
    const key = `0x${'11'.repeat(32)}` as `0x${string}`;
    const p = privateKeyProvider('http://x', key, 1);
    await expect(
      ethCall(p, '0x0000000000000000000000000000000000000001', '0x'),
    ).rejects.toBeInstanceOf(RpcNetworkError);
  });

  test('every endpoint on the wrong chain fails closed', async () => {
    byUrl({ 'http://x': '0x64' });
    const p = httpTransport('http://x', { chainId: 1, retries: 1, retryDelay: 1 });
    await expect(p.request({ method: 'eth_call', params: [] })).rejects.toBeInstanceOf(
      RpcNetworkError,
    );
  });

  // Attestation must repeat: a public URL re-pointed at another network
  // after its probe answered reads as truth until restart. Past the interval the probe runs
  // again, and a mismatch evicts like the first probe.
  test('an endpoint re-pointed at another chain is evicted on re-probe', async () => {
    let chain = '0x1';
    let probes = 0;
    useFetch(async (_url, init) => {
      const body = jsonBody(init) as MockRequest;
      if (body.method === 'eth_chainId') {
        probes++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: chain }), {
          status: 200,
        });
      }
      return ok(body);
    });
    const p = httpTransport('http://rpc', { chainId: 1, retryDelay: 1, attestIntervalMs: 5 });
    expect(await p.request({ method: 'eth_call', params: [] })).toBe('0xok');
    expect(probes).toBe(1);
    expect(await p.request({ method: 'eth_call', params: ['same-interval'] })).toBe('0xok');
    expect(probes).toBe(1); // cached within the interval
    await new Promise((r) => setTimeout(r, 10));
    chain = '0x64'; // re-pointed after attestation
    await expect(p.request({ method: 'eth_call', params: ['after-repoint'] })).rejects.toThrow(
      /no endpoint attests chain/,
    );
    expect(probes).toBe(2); // re-probed, mismatched, evicted
  });
});

describe('private-key client through send()', () => {
  test('send() estimates, signs locally and broadcasts raw: no eth_sendTransaction on the wire', async () => {
    const methods: string[] = [];
    const answer: Record<string, unknown> = {
      eth_chainId: '0x1',
      eth_estimateGas: '0x5208',
      eth_getTransactionCount: '0x0',
      eth_gasPrice: '0x1',
      eth_sendRawTransaction: `0x${'ab'.repeat(32)}`,
    };
    useFetch(async (_url, init) => {
      const body = jsonBody(init);
      const one = (r: MockRequest) => {
        methods.push(String(r.method));
        return { jsonrpc: '2.0', id: r.id, result: answer[String(r.method)] };
      };
      const json = Array.isArray(body) ? body.map(one) : one(body);
      return new Response(JSON.stringify(json), { status: 200 });
    });
    const key = `0x${'11'.repeat(32)}` as const;
    const p = privateKeyProvider('http://x', key, 1);
    const [r] = await send(p, [{ to: privateKeyToAddress(key), data: '0x' }], {
      expectedChainId: 1,
      wait: false,
    });
    expect(r.hash).toBe(answer.eth_sendRawTransaction as `0x${string}`);
    expect(methods).toContain('eth_estimateGas');
    expect(methods).toContain('eth_sendRawTransaction');
    expect(methods).not.toContain('eth_sendTransaction');
    expect(methods).not.toContain('eth_accounts');
  });
});
