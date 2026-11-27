import { z } from "zod";
import deployments from "../../deployments.json" with { type: "json" };

export const xLayerNetworkSchema = z.enum(["mainnet", "testnet"]).default("mainnet");
export type XLayerNetwork = z.output<typeof xLayerNetworkSchema>;
export const xLayerNetworks = {
  mainnet: { ...deployments, rpcUrl: "https://rpc.xlayer.tech" },
  testnet: { ...deployments.testnet, rpcUrl: "https://testrpc.xlayer.tech/terigon" },
};

export function* logBlockRanges(from: bigint, to: bigint) {
  // X Layer's public RPC accepts a 100-block range for log queries.
  for (let fromBlock = from; fromBlock <= to; fromBlock += 100n) {
    const end = fromBlock + 99n;
    yield { fromBlock, toBlock: end < to ? end : to };
  }
}
