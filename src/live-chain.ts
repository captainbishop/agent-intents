import { readFile, realpath } from "node:fs/promises";
import { encodeAbiParameters, createPublicClient, createWalletClient, defineChain, getAddress, http,
  isAddress, isAddressEqual, keccak256, parseAbi, zeroAddress } from "viem";
import type { Abi, Address, Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { RevertedTransaction, escrowAbi, tokenAbi } from "./chain.ts";
import { buildAcceptancePolicy, policyInput } from "./policy.ts";
import { capabilitySchema, invoiceCapability } from "./work.ts";
import { isRepositoryPath } from "./live-state.ts";

const address = z.string().refine((value) => isAddress(value) && !isAddressEqual(value, zeroAddress))
  .transform((value) => getAddress(value));
const privateKey = z.string().regex(/^0x[\da-f]{64}$/i).transform((value) => value as Hex);
const configuration = z.object({
  XLAYER_RPC_URL: z.url({ protocol: /^https$/ }),
  XLAYER_ESCROW: address,
  XLAYER_SETTLEMENT_TOKEN: address,
  TAPEOUT_PROCESSOR: address,
  TAPEOUT_CIRCUIT_ID: z.string().regex(/^[1-9]\d{0,77}$/).transform(BigInt),
  LIVE_BUYER_PRIVATE_KEY: privateKey,
  LIVE_AWARDER_PRIVATE_KEY: privateKey,
  LIVE_VERIFIER_PRIVATE_KEY: privateKey,
  AGENT_INTENTS_STATE_DIR: z.string().min(1),
  AGENT_INTENTS_SOLVERS_FILE: z.string().min(1),
  WORKSPACE_ACCESS_TOKEN: z.string().regex(/^[\w-]{32,}$/),
});
const allowlistSchema = z.record(address, z.array(capabilitySchema).min(1))
  .refine((entries) => Object.values(entries).every((capabilities) => !capabilities.includes(invoiceCapability)));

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
const metadataAbi = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);

export async function loadLiveConfiguration(environment: NodeJS.ProcessEnv = process.env) {
  const parsed = configuration.safeParse(environment);
  if (!parsed.success) {
    const keys = parsed.error.issues.map(({ path }) => path.join("."));
    throw new Error("Live workspace configuration is missing or invalid: " + keys.join(", ") + ".");
  }
  const config = parsed.data;
  const allowlistPath = await realpath(config.AGENT_INTENTS_SOLVERS_FILE);
  if (isRepositoryPath(allowlistPath)) throw new Error("Keep the live solver allowlist outside the repository.");
  const allowlist = allowlistSchema.safeParse(JSON.parse(await readFile(allowlistPath, "utf8")));
  if (!allowlist.success) throw new Error("The solver allowlist must map wallet addresses to supported capabilities.");
  return { config, allowlist: allowlist.data };
}

export async function connectLiveChain(config: z.output<typeof configuration>) {
  const chain = defineChain({
    id: 196, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
    rpcUrls: { default: { http: [config.XLAYER_RPC_URL] } },
  });
  const transport = http(undefined, { timeout: 15000, retryCount: 0 });
  const publicClient = createPublicClient({ chain, transport });
  const buyer = privateKeyToAccount(config.LIVE_BUYER_PRIVATE_KEY);
  const coordinator = privateKeyToAccount(config.LIVE_AWARDER_PRIVATE_KEY);
  const verifier = privateKeyToAccount(config.LIVE_VERIFIER_PRIVATE_KEY);
  if (new Set([buyer.address, coordinator.address, verifier.address]).size !== 3) {
    throw new Error("Use separate buyer, awarder, and verifier accounts.");
  }
  const { XLAYER_ESCROW: escrow, XLAYER_SETTLEMENT_TOKEN: token,
    TAPEOUT_PROCESSOR: processor, TAPEOUT_CIRCUIT_ID: circuitId } = config;
  const policy = buildAcceptancePolicy();
  const policyHash = keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [processor, circuitId, policy.hash],
  ));
  let tokenSymbol: string;
  try {
    if (await publicClient.getChainId() !== chain.id) throw new Error("Wrong chain");
    const settings = { address: escrow, abi: deploymentAbi } as const;
    const expected = { address: processor, abi: processorAbi } as const;
    const metadata = { address: token, abi: metadataAbi } as const;
    const [awarder, checker, asset, evaluator, circuit, requiresExactFunding, commitment, info, netlist, decimals, symbol, accepted, rejected] =
      await Promise.all([
        publicClient.readContract({ ...settings, functionName: "awarder" }),
        publicClient.readContract({ ...settings, functionName: "verifier" }),
        publicClient.readContract({ ...settings, functionName: "token" }),
        publicClient.readContract({ ...settings, functionName: "processor" }),
        publicClient.readContract({ ...settings, functionName: "circuitId" }),
        publicClient.readContract({ ...settings, functionName: "exactFunding" }),
        publicClient.readContract({ address: escrow, abi: escrowAbi, functionName: "policyHash" }),
        publicClient.readContract({ ...expected, functionName: "circuitInfo", args: [circuitId] }),
        publicClient.readContract({ ...expected, functionName: "netlist", args: [circuitId] }),
        publicClient.readContract({ ...metadata, functionName: "decimals" }),
        publicClient.readContract({ ...metadata, functionName: "symbol" }),
        publicClient.readContract({ ...expected, functionName: "eval", args: [circuitId, policyInput(1, 1)] }),
        publicClient.readContract({ ...expected, functionName: "eval", args: [circuitId, policyInput(1, 0)] }),
      ]);
    if (!isAddressEqual(awarder, coordinator.address) || !isAddressEqual(checker, verifier.address) ||
      !isAddressEqual(asset, token) || !isAddressEqual(evaluator, processor) || circuit !== circuitId || !requiresExactFunding ||
      commitment !== policyHash || info[0] !== 64 || info[1] !== 1 || info[2] !== 0 || info[3] !== policy.gates ||
      keccak256(netlist) !== policy.hash || decimals !== 6 || !/^[A-Za-z0-9]{2,12}$/.test(symbol) ||
      accepted !== "0x01" || rejected !== "0x00") throw new Error("Deployment mismatch");
    tokenSymbol = symbol;
  } catch {
    throw new Error("Could not verify the configured X Layer escrow, settlement token, signers, and TapeOut circuit.");
  }
  const domain = { name: "AgentIntents", version: "1", chainId: chain.id, verifyingContract: escrow };
  let transactions = Promise.resolve();
  function write(signer: LocalAccount, address: Address, abi: Abi, functionName: string, args: readonly unknown[]) {
    const transaction = transactions.then(async () => {
      try {
        const wallet = createWalletClient({ account: signer, chain, transport });
        const hash = await wallet.writeContract({ address, abi, functionName, args });
        const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 45000 });
        if (receipt.status !== "success") throw new RevertedTransaction("Transaction reverted: " + functionName);
        return receipt;
      } catch (error) {
        if (error instanceof RevertedTransaction) throw error;
        throw new Error("Could not confirm the X Layer " + functionName + " transaction.");
      }
    });
    transactions = transaction.then(() => {}, () => {});
    return transaction;
  }
  async function jobEvents(id: Hex, startBlock: bigint) {
    const head = await publicClient.getBlockNumber();
    const finalized = head > 0n ? head - 1n : 0n;
    const kinds = ["IntentOpened", "SolverAwarded", "JobClosed"] as const;
    const [events, block] = await Promise.all([Promise.all(kinds.map(async (name) => {
      for (let fromBlock = startBlock; fromBlock <= finalized; fromBlock += 1500n) {
        const toBlock = fromBlock + 1499n < finalized ? fromBlock + 1499n : finalized;
        const logs = await publicClient.getContractEvents({
          address: escrow, abi: escrowAbi, eventName: name, args: { id },
          fromBlock, toBlock, strict: true,
        });
        if (logs.length) return logs[0];
      }
    })), publicClient.getBlock({ blockNumber: finalized })]);
    return { events, finalizedTime: Number(block.timestamp) };
  }
  return { publicClient, buyer, coordinator, verifier, escrow, token, processor, circuitId, policy,
    policyHash, domain, tokenSymbol, tokenAbi, write, jobEvents, processorSource: "xlayer" as const, stop() {} };
}
