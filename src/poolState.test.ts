import { beforeEach, describe, expect, test } from "bun:test";
import { HttpError } from "./api.js";
import {
  activityCursor,
  fetchActivityAfter,
  fetchPoolParamsBulk,
  fetchPoolState,
  legNeedsChain,
  type PoolLegRead,
  type PoolLegState,
  parsePoolState,
  resetPoolStateStore,
} from "./poolState.js";
import { call } from "./cli/mcp.js";

const leg = (o: Record<string, unknown> = {}) => ({
  token: "0xD18B7EC58CDF4876F6AFEBD3ED1730E4CE10414B",
  symbol: "CBBTC",
  snapshotBlock: 10,
  stale: false,
  ageMs: 500,
  decimals: 8,
  flags: 3824,
  reserves: "29093926",
  liabilities: "28602723",
  invested: "0",
  liquidReserves: "29093926",
  liquidityIndexWad: "1000280056705725967",
  minLiquidity: "0",
  depositCapCode: 36,
  deadSeedPow10: 1,
  curveId: 6,
  minFeePbps: 300,
  lpToken: "0xdb8b343bb0c89ccf34862d0f33351d60fca9b19d",
  lpTotalSupply: "28593834",
  hook: { flags: 0, target: "0x0000000000000000000000000000000000000000" },
  mark: null,
  ...o,
});
const pool = (o: Record<string, unknown> = {}) => ({
  address: "0xBBBBBBBD7060B1CED79C381EAD40D73FCB9AE0C6",
  tag: "btr-core",
  generation: "v2",
  status: "live",
  seq: 1,
  etag: "e",
  snapshotBlock: 10,
  stale: false,
  storageVersion: 12,
  feeParams: { protoSharePct: 10, flowCooldownSecs: 15 },
  solvency: { cWad: "997472456410008521", ok: true, tollWad: "708529511881702" },
  legs: [leg()],
  ...o,
});
const body = (pools = [pool()]) => ({ v: 1, chainId: 143, block: 10, servedAt: 1000, pools });

beforeEach(() => resetPoolStateStore());

const read = (l: PoolLegState): PoolLegRead => {
  if (l.unread) throw new Error("expected a read leg");
  return l;
};

describe("parsePoolState", () => {
  test("decimal-string ints become bigint, addresses lowercased", () => {
    const s = parsePoolState(body());
    const l = read(s.pools[0].legs[0]);
    expect(l.reserves).toBe(29093926n);
    expect(l.liquidityIndexWad).toBe(1000280056705725967n);
    expect(s.pools[0].solvency?.cWad).toBe(997472456410008521n);
    expect(s.pools[0].address).toBe("0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6");
  });
  test("null feeParams/solvency stay null, never 0", () => {
    const p = parsePoolState(body([pool({ feeParams: null, solvency: null })])).pools[0];
    expect(p.feeParams).toBeNull();
    expect(p.solvency).toBeNull();
  });
  test("one null (unread) leg parses as unread; siblings stay intact", () => {
    const unread = leg({
      stale: true,
      ageMs: null,
      reserves: null,
      liabilities: null,
      invested: null,
      liquidReserves: null,
      liquidityIndexWad: null,
      minLiquidity: null,
      depositCapCode: null,
      deadSeedPow10: null,
      curveId: null,
      minFeePbps: null,
      lpTotalSupply: null,
    });
    const s = parsePoolState(body([pool({ legs: [unread, leg({ symbol: "WMON" })] })]));
    const [a, b] = s.pools[0].legs;
    expect(a).toEqual({
      token: "0xd18b7ec58cdf4876f6afebd3ed1730e4ce10414b",
      symbol: "CBBTC",
      snapshotBlock: 10,
      stale: true,
      unread: true,
    });
    expect(b.unread).toBe(false);
    expect(read(b).symbol).toBe("WMON");
    expect(read(b).reserves).toBe(29093926n);
    expect(read(b).lpTotalSupply).toBe(28593834n);
    expect(s.pools[0].stale).toBe(false);
  });
  test("a pool with no legs (null storageVersion) parses; other pools kept", () => {
    const empty = pool({ legs: [], storageVersion: null, feeParams: null, solvency: null });
    const s = parsePoolState(body([empty, pool({ tag: "other" })]));
    expect(s.pools[0].legs).toEqual([]);
    expect(s.pools[0].storageVersion).toBeUndefined();
    expect(s.pools[1].tag).toBe("other");
    expect(s.pools[1].storageVersion).toBe(12);
  });
  test("a null lpToken becomes undefined, never the string 'null'", () => {
    const nonLp = leg({ lpToken: null, lpTotalSupply: null });
    const a = read(parsePoolState(body([pool({ legs: [nonLp] })])).pools[0].legs[0]);
    expect(a.lpToken).toBeUndefined();
    expect(a.lpTotalSupply).toBeUndefined();
  });
  test("a null lpToken on a stale leg is unread: a failed read, not 'no LP token'", () => {
    const [staleNull, staleLp] = parsePoolState(
      body([
        pool({
          legs: [leg({ lpToken: null, lpTotalSupply: null, stale: true }), leg({ stale: true })],
        }),
      ]),
    ).pools[0].legs;
    expect(staleNull.unread).toBe(true);
    expect("lpToken" in staleNull).toBe(false);
    // A stale leg whose lpToken did read stays a read (stale) leg.
    expect(read(staleLp).lpToken).toBe("0xdb8b343bb0c89ccf34862d0f33351d60fca9b19d");
  });
  test("LP leg with null ageMs or null lpTotalSupply is unread", () => {
    const [noAge, noSupply] = parsePoolState(
      body([pool({ legs: [leg({ ageMs: null }), leg({ lpTotalSupply: null })] })]),
    ).pools[0].legs;
    expect(noAge.unread).toBe(true);
    expect(noSupply.unread).toBe(true);
  });
  test("unread leg needs a chain read even when the pool is live and fresh", () => {
    const s = parsePoolState(body([pool({ legs: [leg({ ageMs: null, stale: false })] })]));
    const p = s.pools[0];
    expect(p.stale).toBe(false);
    expect(legNeedsChain(p, p.legs[0])).toBe(true);
    expect(legNeedsChain(p, parsePoolState(body()).pools[0].legs[0])).toBe(false);
  });
  test("a missing required pool field still throws", () => {
    expect(() => parsePoolState(body([pool({ seq: null })]))).toThrow("seq");
    expect(() => parsePoolState(body([pool({ storageVersion: null })]))).toThrow("storageVersion");
  });
  test("a number where a decimal string belongs is refused", () => {
    expect(() => parsePoolState(body([pool({ legs: [leg({ reserves: 1 })] })]))).toThrow(
      "reserves",
    );
  });
  test("superseded is always stale; stale leg needs chain", () => {
    const s = parsePoolState(
      body([pool({ status: "superseded" }), pool({ legs: [leg({ stale: true })] })]),
    );
    expect(s.pools[0].stale).toBe(true);
    expect(legNeedsChain(s.pools[0])).toBe(true);
    expect(legNeedsChain(s.pools[1])).toBe(false);
    expect(legNeedsChain(s.pools[1], s.pools[1].legs[0])).toBe(true);
  });
  test("halted and retired pools read chain", () => {
    const s = parsePoolState(body([pool({ status: "halted" }), pool({ status: "retired" })]));
    expect(s.pools.map((p) => legNeedsChain(p))).toEqual([true, true]);
  });
});

describe("fetchPoolState", () => {
  test("ETag round trip: 304 reuses the stored snapshot", async () => {
    const seen: (string | null)[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      const inm = new Headers(init.headers).get("If-None-Match");
      seen.push(inm);
      return inm === '"x1"'
        ? new Response(null, { status: 304 })
        : new Response(JSON.stringify(body()), { status: 200, headers: { etag: '"x1"' } });
    }) as unknown as typeof fetch;
    const a = await fetchPoolState(143, undefined, { fetch: f, base: "http://t" });
    const b = await fetchPoolState(143, undefined, { fetch: f, base: "http://t" });
    expect(seen).toEqual([null, '"x1"']);
    expect(b).toBe(a);
  });
  test("a body for another chain is refused", async () => {
    const f = (async () => new Response(JSON.stringify(body()))) as unknown as typeof fetch;
    await expect(fetchPoolState(1, undefined, { fetch: f, base: "http://c" })).rejects.toThrow(
      "chainId",
    );
  });
  test("503 throws HttpError for the chain fallback", async () => {
    const f = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    await expect(
      fetchPoolState(143, { tag: "btr-core" }, { fetch: f, base: "http://t" }),
    ).rejects.toBeInstanceOf(HttpError);
  });
});

test("fetchPoolParamsBulk: one call, sorted dedup addresses, <= 32", async () => {
  const urls: string[] = [];
  const f = (async (u: string) => {
    urls.push(u);
    return new Response(JSON.stringify({ chainId: 143, pools: {}, errors: {} }));
  }) as unknown as typeof fetch;
  await fetchPoolParamsBulk(
    143,
    { addresses: ["0xB", "0xa", "0xb"] },
    { fetch: f, base: "http://t" },
  );
  expect(urls).toEqual(["http://t/v1/pools/params?addresses=0xa%2C0xb&chainId=143"]);
  expect(() => fetchPoolParamsBulk(143, { tags: [] })).toThrow();
});

test("activityCursor is t:block:logIndex", () => {
  const r = { txHash: "0x3", logIndex: 1, block: 3, t: 3 };
  expect(activityCursor(r)).toBe("3:3:1");
});

test("fetchActivityAfter keeps the cursor's colons raw: the gateway refuses `%`", async () => {
  const urls: string[] = [];
  const f = (async (u: string | URL) => {
    urls.push(String(u));
    return new Response(JSON.stringify({ chainId: 143, events: [], nextAfter: null }));
  }) as unknown as typeof fetch;
  await fetchActivityAfter(
    143,
    "1795812153000:125959243:153",
    { limit: 200 },
    { fetch: f, base: "http://t" },
  );
  expect(urls).toEqual([
    "http://t/v1/activity?limit=200&after=1795812153000:125959243:153&chainId=143",
  ]);
});

test("MCP pools_state tool shares the store", async () => {
  const f = (async () => new Response(JSON.stringify(body()))) as unknown as typeof fetch;
  const out = (await call("pools_state", { chain: 143 }, { fetch: f, base: "http://m" })) as {
    pools: unknown[];
  };
  expect(out.pools).toHaveLength(1);
  const again = await fetchPoolState(143, undefined, {
    fetch: (async () => new Response(null, { status: 304 })) as unknown as typeof fetch,
    base: "http://m",
  });
  expect(again).toBe(out as never);
});
