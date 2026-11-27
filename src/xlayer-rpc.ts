export function* logBlockRanges(from: bigint, to: bigint) {
  // X Layer's public RPC accepts a 100-block range for log queries.
  for (let fromBlock = from; fromBlock <= to; fromBlock += 100n) {
    const end = fromBlock + 99n;
    yield { fromBlock, toBlock: end < to ? end : to };
  }
}
