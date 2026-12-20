/**
 * Independent chain reads for callers that must not trust BTR's own `/v1/rpc` relay: the relay's
 * operator also writes the swap floor, so re-pricing a floor through it checks the server against
 * itself. `quorumProvider` reads the chain's public endpoints (`CHAIN_QUORUM_RPCS`, distinct
 * operators) and takes an `eth_call` only when {@link QUORUM} of them return the same bytes at the
 * same block. Fewer endpoints than that, fewer answers than that, or ANY disagreement refuses:
 * there is no fallback to the relay.
 */

import { CHAIN_QUORUM_RPCS } from './rpcs.generated';
import { type TransportOpts, httpTransport } from './transport';
import type { Eip1193Provider } from './types';

/** Endpoints that must answer, and agree. A transport failure or a revert does not vote. */
export const QUORUM = 2;

export function quorumProvider(
  chainId: number,
  o: Pick<TransportOpts, 'fetch' | 'timeout'> & { urls?: readonly string[] } = {},
): Eip1193Provider {
  const urls = o.urls ?? CHAIN_QUORUM_RPCS[chainId] ?? [];
  if (urls.length < QUORUM) {
    throw new Error(`chain ${chainId}: fewer than ${QUORUM} independent RPC endpoints`);
  }
  const nodes = urls.map((u) =>
    httpTransport(u, { chainId, retries: 1, batch: false, fetch: o.fetch, timeout: o.timeout }),
  );
  const refuse = (why: string): never => {
    throw new Error(`chain ${chainId}: RPC quorum ${why}`);
  };
  return {
    request: async ({ method, params }) => {
      if (method !== 'eth_call') return refuse(`serves eth_call only, not ${method}`);
      const [call] = (params ?? []) as unknown[];
      // One block every voter has: the QUORUM-th highest reported head.
      const heads = (
        await Promise.allSettled(nodes.map((n) => n.request({ method: 'eth_blockNumber' })))
      )
        .flatMap((r) => (r.status === 'fulfilled' ? [BigInt(r.value as string)] : []))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      if (heads.length < QUORUM) return refuse('heads unavailable');
      const tag = `0x${heads[QUORUM - 1].toString(16)}`;
      const answers = (
        await Promise.allSettled(
          nodes.map((n) => n.request({ method: 'eth_call', params: [call, tag] })),
        )
      ).flatMap((r) => (r.status === 'fulfilled' ? [String(r.value)] : []));
      if (answers.length < QUORUM) return refuse('too few answers');
      if (new Set(answers).size !== 1) return refuse('answers disagree');
      return answers[0];
    },
  };
}
