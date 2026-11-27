import { createPublicClient, defineChain, encodeAbiParameters, getAddress, http, isAddress, isAddressEqual,
  keccak256, maxUint256, parseAbi, zeroAddress } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { z } from "zod";
import { buildAcceptancePolicy, policyInput } from "../../agent-intents-tapeout/policy.ts";
import { escrowAbi, tokenAbi } from "./contracts.ts";
import { xLayerNetworkSchema, xLayerNetworks } from "./xlayer-rpc.ts";
import type { XLayerNetwork } from "./xlayer-rpc.ts";

export const deploymentAddress = z.string().refine((value) => isAddress(value) && !isAddressEqual(value, zeroAddress))
  .transform((value) => getAddress(value));
export const settlementSchema = z.object({
  XLAYER_NETWORK: xLayerNetworkSchema,
  XLAYER_RPC_URL: z.url({ protocol: /^https$/ }),
  XLAYER_SETTLEMENT_TOKEN: deploymentAddress,
  TAPEOUT_PROCESSOR: deploymentAddress,
  TAPEOUT_CIRCUIT_ID: z.string().regex(/^[1-9]\d{0,77}$/).transform(BigInt).refine((id) => id <= maxUint256),
});
export const deploymentSchema = settlementSchema.extend({ XLAYER_ESCROW: deploymentAddress });
export const deploymentRolesSchema = z.object({ XLAYER_AWARDER: deploymentAddress, XLAYER_VERIFIER: deploymentAddress });
export type SettlementConfig = Omit<z.output<typeof settlementSchema>, "XLAYER_RPC_URL" | "XLAYER_NETWORK">
  & { XLAYER_NETWORK?: XLayerNetwork };
export type DeploymentReader = Pick<PublicClient, "getChainId" | "getBlock" | "readContract">;
export type DeploymentRoles = { awarder: Address; verifier: Address };

const deploymentAbi = parseAbi([
  "function awarder() view returns (address)",
  "function verifier() view returns (address)",
  "function token() view returns (address)",
  "function processor() view returns (address)",
  "function circuitId() view returns (uint256)",
  "function exactFunding() view returns (bool)",
]);
const processorAbi = parseAbi([
  "function circuitInfo(uint256 id) view returns (uint32, uint32, uint32, uint32)",
  "function netlist(uint256 id) view returns (bytes)",
  "function eval(uint256 id, bytes inputs) view returns (bytes)",
]);
const tokenMetadataAbi = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);

export class DeploymentCheckError extends Error {}

export function connectXLayerRpc(rpcUrl: string, network: XLayerNetwork = "mainnet") {
  const { chainId, network: name } = xLayerNetworks[network];
  const chain = defineChain({
    id: chainId, name, testnet: network === "testnet", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(undefined, { timeout: 15000, retryCount: 0 });
  const publicClient = createPublicClient({ chain, transport, ccipRead: false });
  return { chain, transport, publicClient };
}

export async function readDeploymentValue<T>(label: string, operation: () => Promise<T>) {
  try { return await operation(); }
  catch { throw new DeploymentCheckError("Could not read " + label + "."); }
}

export async function readXLayerBlock(client: Pick<DeploymentReader, "getChainId" | "getBlock">, network: XLayerNetwork = "mainnet") {
  const expected = xLayerNetworks[network];
  const chainId = await readDeploymentValue("the RPC chain ID", () => client.getChainId());
  if (chainId !== expected.chainId) {
    throw new DeploymentCheckError("Expected " + expected.network + " (" + expected.chainId + "). RPC returned " + chainId + ".");
  }
  const { number: blockNumber, hash: blockHash } = await readDeploymentValue("the latest X Layer block", () => client.getBlock({ blockTag: "latest" }));
  return { chainId, blockNumber, blockHash };
}

export async function checkXLayerBlock(client: Pick<DeploymentReader, "getBlock">, block: { blockNumber: bigint; blockHash: Hex }) {
  const atHeight = await readDeploymentValue("the verification block", () => client.getBlock({ blockNumber: block.blockNumber }));
  if (atHeight.hash !== block.blockHash) throw new DeploymentCheckError("The verification block changed. Run the check again.");
}

export async function verifyXLayerDeployment(client: DeploymentReader, config: SettlementConfig & { XLAYER_ESCROW: Address }, roles: DeploymentRoles) {
  const escrow = deploymentAddress.safeParse(config.XLAYER_ESCROW);
  if (!escrow.success) throw new DeploymentCheckError("Set a valid X Layer escrow address.");
  const settlement = await verifyXLayerSettlement(client, config, roles, escrow.data);
  return { escrow: escrow.data, ...settlement };
}

export async function verifyXLayerSettlement(client: DeploymentReader, config: SettlementConfig, roles: DeploymentRoles, escrow?: Address) {
  if (isAddressEqual(roles.awarder, roles.verifier)) {
    throw new DeploymentCheckError("Use separate expected awarder and verifier addresses.");
  }
  const block = await readXLayerBlock(client, config.XLAYER_NETWORK);
  const { blockNumber } = block;
  const { XLAYER_SETTLEMENT_TOKEN: token, TAPEOUT_PROCESSOR: processor, TAPEOUT_CIRCUIT_ID: circuitId } = config;
  const policy = buildAcceptancePolicy();
  const policyHash = keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [processor, circuitId, policy.hash],
  ));

  if (escrow) {
    const settings = { address: escrow, abi: deploymentAbi, blockNumber } as const;
    const [awarder, verifier, asset, evaluator, circuit, requiresExactFunding, commitment] = await readDeploymentValue("the escrow configuration", () =>
      Promise.all([
        client.readContract({ ...settings, functionName: "awarder" }),
        client.readContract({ ...settings, functionName: "verifier" }),
        client.readContract({ ...settings, functionName: "token" }),
        client.readContract({ ...settings, functionName: "processor" }),
        client.readContract({ ...settings, functionName: "circuitId" }),
        client.readContract({ ...settings, functionName: "exactFunding" }),
        client.readContract({ ...settings, abi: escrowAbi, functionName: "policyHash" }),
      ]));
    if (!isAddressEqual(awarder, roles.awarder)) throw new DeploymentCheckError("The escrow awarder address does not match.");
    if (!isAddressEqual(verifier, roles.verifier)) throw new DeploymentCheckError("The escrow verifier address does not match.");
    if (!isAddressEqual(asset, token)) throw new DeploymentCheckError("The escrow settlement token address does not match.");
    if (!isAddressEqual(evaluator, processor)) throw new DeploymentCheckError("The escrow TapeOut processor address does not match.");
    if (circuit !== circuitId) throw new DeploymentCheckError("The escrow TapeOut circuit ID does not match.");
    if (!requiresExactFunding) throw new DeploymentCheckError("The escrow must enforce exact funding.");
    if (commitment !== policyHash) throw new DeploymentCheckError("The escrow policy commitment does not match the expected netlist.");
  }

  const metadata = { address: token, abi: tokenMetadataAbi, blockNumber } as const;
  const published = { address: processor, abi: processorAbi, blockNumber } as const;
  const [[decimals, tokenSymbol], [info, netlist, accepted, rejected]] = await Promise.all([
    readDeploymentValue("the settlement token ERC-20 interface", () => Promise.all([
      client.readContract({ ...metadata, functionName: "decimals" }),
      client.readContract({ ...metadata, functionName: "symbol" }),
      client.readContract({ ...metadata, abi: tokenAbi, functionName: "balanceOf", args: [roles.awarder] }),
      client.readContract({ ...metadata, abi: tokenAbi, functionName: "allowance", args: [roles.awarder, escrow ?? roles.verifier] }),
    ])),
    readDeploymentValue("the published TapeOut circuit", () => Promise.all([
      client.readContract({ ...published, functionName: "circuitInfo", args: [circuitId] }),
      client.readContract({ ...published, functionName: "netlist", args: [circuitId] }),
      client.readContract({ ...published, functionName: "eval", args: [circuitId, policyInput(1, 1)] }),
      client.readContract({ ...published, functionName: "eval", args: [circuitId, policyInput(1, 0)] }),
    ])),
  ]);
  if (decimals !== 6 || !/^[A-Za-z0-9]{2,12}$/.test(tokenSymbol)) {
    throw new DeploymentCheckError("The settlement token needs six decimals and a valid symbol.");
  }
  if (info[0] !== 64 || info[1] !== 1 || info[2] !== 0 || info[3] !== policy.gates || keccak256(netlist) !== policy.hash) {
    throw new DeploymentCheckError("The published TapeOut circuit metadata or netlist does not match.");
  }
  if (accepted !== "0x01" || rejected !== "0x00") {
    throw new DeploymentCheckError("The published TapeOut circuit failed the acceptance checks.");
  }
  await checkXLayerBlock(client, block);
  return { ...block, token, tokenSymbol, processor, circuitId, ...roles, policyHash, policy };
}
