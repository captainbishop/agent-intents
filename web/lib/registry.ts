import { BaseError, ContractFunctionRevertedError, getAddress, maxUint256, parseAbi, zeroAddress } from "viem";
import type { PublicClient } from "viem";
import { z } from "zod";
import { checkXLayerBlock, readXLayerBlock } from "./deployment.ts";
import { providerJson } from "./provider-http.ts";
import { xLayerNetworks } from "./xlayer-rpc.ts";
import type { XLayerNetwork } from "./xlayer-rpc.ts";

export const registryAbi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
  "error ERC721NonexistentToken(uint256 tokenId)",
]);
export const agentIdSchema = z.string().regex(/^\d{1,78}$/).transform(BigInt).refine((id) => id <= maxUint256);
export const discoveryQuery = z.string().trim().min(1).max(120)
  .refine((query) => !/^\d+$/.test(query) || agentIdSchema.safeParse(query).success);

const indexItem = z.object({
  chain_id: z.number(),
  contract_address: z.string(),
  token_id: agentIdSchema,
  name: z.unknown().optional(),
});
const indexName = z.string().trim().min(1).max(200);
type RegistryClient = Pick<PublicClient, "getChainId" | "getBlock" | "getCode" | "readContract">;

export async function searchRegistryIndex(network: XLayerNetwork, search: string, limit = 25) {
  const { chainId, erc8004IdentityRegistry } = xLayerNetworks[network];
  const url = new URL("https://api.8004scan.io/api/v1/agents");
  url.search = new URLSearchParams({ chain_id: String(chainId), search, limit: String(limit) }).toString();
  const response = z.object({ items: z.array(z.unknown()).max(limit) })
    .parse(await providerJson(url, { signal: AbortSignal.timeout(10000) }, 256_000));
  const matches = new Map<bigint, { id: bigint; name?: string }>();
  for (const entry of response.items) {
    const parsed = indexItem.safeParse(entry);
    if (!parsed.success) continue;
    const { chain_id, contract_address, token_id: id, name } = parsed.data;
    if (chain_id === chainId && contract_address.toLowerCase() === erc8004IdentityRegistry.toLowerCase() && !matches.has(id)) {
      matches.set(id, { id, name: indexName.safeParse(name).data });
    }
  }
  return [...matches.values()];
}

export async function openAgentRegistry(client: RegistryClient, network: XLayerNetwork) {
  const address = getAddress(xLayerNetworks[network].erc8004IdentityRegistry);
  const block = await readXLayerBlock(client, network);
  const atBlock = { address, blockHash: block.blockHash, requireCanonical: true } as const;
  const code = await client.getCode(atBlock);
  if (!code || code === "0x") throw new Error("The X Layer identity registry is unavailable.");

  async function readIdentity(id: bigint) {
    const context = { ...atBlock, abi: registryAbi, args: [id] } as const;
    const owner = await client.readContract({ ...context, functionName: "ownerOf" }).catch((error: unknown) => {
      const reverted = error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError);
      if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName === "ERC721NonexistentToken") return undefined;
      throw error;
    });
    if (!owner || owner === zeroAddress) return;
    const wallet = await client.readContract({ ...context, functionName: "getAgentWallet" });
    return { owner: getAddress(owner), wallet: wallet === zeroAddress ? null : getAddress(wallet) };
  }

  return { ...block, address, readIdentity };
}

export async function discoverAgents(client: RegistryClient, network: XLayerNetwork, query: string) {
  const exact = agentIdSchema.safeParse(query);
  const hits = exact.success ? [{ id: exact.data, name: undefined }] : await searchRegistryIndex(network, query, 10);
  if (!hits.length) return { block: null, unavailable: 0, agents: [] };
  const registry = await openAgentRegistry(client, network);
  const records = await Promise.all(hits.map(async ({ id, name }) => {
    try {
      const identity = await registry.readIdentity(id);
      return identity ? { id: id.toString(), name, ...identity } : undefined;
    } catch {
      return null;
    }
  }));
  await checkXLayerBlock(client, registry);
  return {
    block: registry.blockNumber.toString(),
    unavailable: records.filter((record) => record === null).length,
    agents: records.flatMap((record) => record ? [record] : []),
  };
}
