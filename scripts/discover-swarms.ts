import { parseArgs } from "node:util";
import { createPublicClient, getAddress, http, parseAbi, zeroAddress } from "viem";
import { z } from "zod";
import { inspectAgentCard } from "../web/lib/a2a.ts";
import { providerJson } from "../web/lib/provider-http.ts";
import { logBlockRanges, xLayerNetworkSchema, xLayerNetworks } from "../web/lib/xlayer-rpc.ts";

const abi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);
const metadataSchema = z.object({
  name: z.string().trim().min(1).max(200),
  services: z.array(z.object({ name: z.string(), endpoint: z.string(), version: z.string().optional() })).max(100).default([]),
  active: z.boolean().optional(),
});
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    card: { type: "string", multiple: true }, "metadata-origin": { type: "string", multiple: true },
    "from-block": { type: "string" }, "to-block": { type: "string" },
    search: { type: "string" },
  },
});
const integer = (value: string) => {
  if (!/^\d{1,77}$/.test(value)) throw new Error("Use unsigned decimal agent IDs and block numbers.");
  return BigInt(value);
};

function https(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Use HTTPS URLs without embedded credentials.");
  }
  return url;
}

async function indexedAgentIds(chainId: number, registry: string, search: string) {
  const url = new URL("https://api.8004scan.io/api/v1/agents");
  url.search = new URLSearchParams({ chain_id: String(chainId), search, limit: "25" }).toString();
  const response = z.object({ items: z.array(z.object({
    chain_id: z.number(), contract_address: z.string(), token_id: z.string().regex(/^\d{1,77}$/),
  })).max(25) }).parse(await providerJson(url, { signal: AbortSignal.timeout(10000) }, 256_000));
  return [...new Set(response.items.filter((item) => item.chain_id === chainId &&
    item.contract_address.toLowerCase() === registry.toLowerCase()).map((item) => integer(item.token_id)))];
}

async function main() {
  const search = values.search?.trim();
  if (search !== undefined && (!search || search.length > 120 || positionals.length || values.card?.length ||
    values["from-block"] !== undefined || values["to-block"] !== undefined)) {
    console.error("Search with 1–120 characters and use only one discovery method per call.");
    process.exitCode = 1;
    return;
  }
  if (values.card?.length) {
    for (const cardUrl of values.card) {
      const { card, endpoint } = await inspectAgentCard(cardUrl);
      console.log(JSON.stringify({
        name: card.name, version: card.protocolVersion, endpoint: endpoint.origin + endpoint.pathname,
        skills: card.skills.map(({ id, name }) => ({ id, name })),
      }, null, 2));
    }
    return;
  }

  const network = xLayerNetworkSchema.safeParse(process.env.XLAYER_NETWORK);
  if (!network.success) throw new Error("Set XLAYER_NETWORK to mainnet or testnet.");
  const profile = xLayerNetworks[network.data];
  const registry = getAddress(profile.erc8004IdentityRegistry);
  const rpc = https(process.env.XLAYER_RPC_URL ?? profile.rpcUrl);
  const client = createPublicClient({ transport: http(rpc.href, { timeout: 12000, retryCount: 0 }), ccipRead: false });
  const origins = new Set(values["metadata-origin"]?.map((origin) => https(origin).origin));
  if (await client.getChainId() !== profile.chainId) throw new Error("The discovery RPC must be " + profile.network + ".");
  const block = await client.getBlockNumber();
  const registryCode = await client.getCode({ address: registry, blockNumber: block });
  if (!registryCode || registryCode === "0x") throw new Error("The ERC-8004 identity registry is missing on " + profile.network + ".");
  const ids = search ? await indexedAgentIds(profile.chainId, registry, search) : [...new Set(positionals.map(integer))];
  if (search) {
    console.log("Indexed candidates for on-chain lookup: " + ids.length);
  } else if (!ids.length) {
    const to = values["to-block"] ? integer(values["to-block"]) : block;
    const from = values["from-block"] ? integer(values["from-block"]) : to > 99n ? to - 99n : 0n;
    if (to < from || to > block || to - from >= 1500n) throw new Error("Use a confirmed range of up to 1,500 blocks.");
    const registered = new Set<bigint>();
    for (const range of logBlockRanges(from, to)) {
      const registrations = await client.getContractEvents({
        address: registry, abi, eventName: "Registered", ...range, strict: true,
      });
      for (const { args } of registrations) registered.add(args.agentId);
    }
    ids.push(...registered);
    console.log("Registered in blocks " + from + "–" + to + ": " + ids.length);
  }
  if (ids.length > 50) throw new Error("Inspect up to 50 identities per call. Narrow the range or list specific IDs.");
  console.log(profile.network + " ERC-8004 identities at block " + block);
  for (const id of ids) {
    const chain = { address: registry, abi, args: [id], blockNumber: block } as const;
    try {
      const [owner, wallet, uri] = await Promise.all([
        client.readContract({ ...chain, functionName: "ownerOf" }),
        client.readContract({ ...chain, functionName: "getAgentWallet" }),
        client.readContract({ ...chain, functionName: "tokenURI" }),
      ]);
      const inline = uri.startsWith("data:application/json;base64,");
      let source: unknown;
      let metadata = inline ? "inline" : "unresolved";
      try {
        if (inline && uri.length <= 64029) {
          source = JSON.parse(Buffer.from(uri.slice("data:application/json;base64,".length), "base64").toString("utf8"));
        } else if (uri && !inline) {
          const url = https(uri);
          metadata = url.origin + url.pathname;
          if (origins.has(url.origin)) source = await providerJson(url, { signal: AbortSignal.timeout(6000) });
        }
      } catch { /* Keep the onchain identity visible when its metadata cannot be read. */ }
      const record = metadataSchema.safeParse(source);
      const cards = record.success ? record.data.services.flatMap(({ name, endpoint }) => {
        if (name.toLowerCase() !== "a2a") return [];
        try { const url = https(endpoint); return [url.origin + url.pathname]; } catch { return []; }
      }) : [];
      console.log(JSON.stringify({ id: id.toString(), owner, wallet: wallet === zeroAddress ? null : wallet, metadata,
        name: record.success ? record.data.name : undefined, declaredActive: record.success ? record.data.active : undefined,
        a2aCards: cards }));
    } catch {
      console.log(JSON.stringify({ id: id.toString(), status: "Identity could not be read" }));
    }
  }
}

await main().catch(() => {
  console.error("Discovery could not complete. Check the inputs, X Layer RPC, public index, or A2A endpoint.");
  process.exitCode = 1;
});
