import { readFile, realpath } from "node:fs/promises";
import { createWalletClient, encodeFunctionData } from "viem";
import type { Abi, Address, Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { RevertedTransaction, escrowAbi, tokenAbi } from "./contracts.ts";
import { connectXLayerRpc, deploymentAddress, deploymentSchema, verifyXLayerDeployment } from "./deployment.ts";
import { capabilitySchema, invoiceCapability } from "./work.ts";
import { isRepositoryPath } from "./repository.ts";
import { logBlockRanges } from "./xlayer-rpc.ts";

const privateKey = z.string().regex(/^0x[\da-f]{64}$/i).transform((value) => value as Hex);
const configuration = deploymentSchema.extend({
  LIVE_BUYER_PRIVATE_KEY: privateKey,
  LIVE_AWARDER_PRIVATE_KEY: privateKey,
  LIVE_VERIFIER_PRIVATE_KEY: privateKey,
  ROUTEMILL_STATE_DIR: z.string().min(1),
  ROUTEMILL_SOLVERS_FILE: z.string().optional(),
  WORKSPACE_ACCESS_TOKEN: z.string().regex(/^[\w-]{32,}$/),
});
const allowlistSchema = z.record(deploymentAddress, z.array(capabilitySchema).min(1))
  .refine((entries) => Object.values(entries).every((capabilities) => !capabilities.includes(invoiceCapability)));

export async function loadLiveConfiguration(environment: NodeJS.ProcessEnv = process.env) {
  const parsed = configuration.safeParse({
    ...environment,
    ROUTEMILL_STATE_DIR: environment.ROUTEMILL_STATE_DIR ?? environment.AGENT_INTENTS_STATE_DIR,
    ROUTEMILL_SOLVERS_FILE: environment.ROUTEMILL_SOLVERS_FILE ?? environment.AGENT_INTENTS_SOLVERS_FILE,
  });
  if (!parsed.success) {
    const keys = parsed.error.issues.map(({ path }) => path.join("."));
    throw new Error("Live workspace configuration is missing or invalid: " + keys.join(", ") + ".");
  }
  const config = parsed.data;
  if (!config.ROUTEMILL_SOLVERS_FILE) return { config, allowlist: {} };
  const allowlistPath = await realpath(config.ROUTEMILL_SOLVERS_FILE);
  if (isRepositoryPath(allowlistPath)) throw new Error("Keep the live solver allowlist outside the repository.");
  const allowlist = allowlistSchema.safeParse(JSON.parse(await readFile(allowlistPath, "utf8")));
  if (!allowlist.success) throw new Error("The solver allowlist must map wallet addresses to supported capabilities.");
  return { config, allowlist: allowlist.data };
}

export async function connectLiveChain(config: z.output<typeof configuration>) {
  const { chain, transport, publicClient } = connectXLayerRpc(config.XLAYER_RPC_URL, config.XLAYER_NETWORK);
  const buyer = privateKeyToAccount(config.LIVE_BUYER_PRIVATE_KEY);
  const coordinator = privateKeyToAccount(config.LIVE_AWARDER_PRIVATE_KEY);
  const verifier = privateKeyToAccount(config.LIVE_VERIFIER_PRIVATE_KEY);
  if (new Set([buyer.address, coordinator.address, verifier.address]).size !== 3) {
    throw new Error("Use separate buyer, awarder, and verifier accounts.");
  }
  const { escrow, token, processor, circuitId, policy, policyHash, tokenSymbol } = await verifyXLayerDeployment(publicClient, config, {
    awarder: coordinator.address, verifier: verifier.address,
  });
  const domain = { name: "AgentIntents", version: "1", chainId: chain.id, verifyingContract: escrow };
  let transactions = Promise.resolve();
  function write(signer: LocalAccount, address: Address, abi: Abi, functionName: string, args: readonly unknown[], beforeSend?: () => void) {
    const transaction = transactions.then(async () => {
      const wallet = createWalletClient({ account: signer, chain, transport });
      const failed = () => new Error("Could not confirm the X Layer " + functionName + " transaction.");
      let signedTransaction: Hex | undefined;
      if (beforeSend) {
        try {
          const data = encodeFunctionData({ abi, functionName, args });
          const prepared = await wallet.prepareTransactionRequest({ to: address, data });
          signedTransaction = await wallet.signTransaction(prepared);
        } catch {
          throw failed();
        }
        // An approval can change while the RPC prepares the transaction.
        beforeSend();
      }
      try {
        const hash = signedTransaction ? await wallet.sendRawTransaction({ serializedTransaction: signedTransaction }) :
          await wallet.writeContract({ address, abi, functionName, args });
        const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 45000 });
        if (receipt.status !== "success") throw new RevertedTransaction("Transaction reverted: " + functionName);
        return receipt;
      } catch (error) {
        if (error instanceof RevertedTransaction) throw error;
        throw failed();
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
      for (const range of logBlockRanges(startBlock, finalized)) {
        const logs = await publicClient.getContractEvents({
          address: escrow, abi: escrowAbi, eventName: name, args: { id },
          ...range, strict: true,
        });
        if (logs.length) return logs[0];
      }
    })), publicClient.getBlock({ blockNumber: finalized })]);
    return { events, finalizedTime: Number(block.timestamp) };
  }
  const processorSource = config.XLAYER_NETWORK === "testnet" ? "xlayer-testnet" : "xlayer";
  return { publicClient, buyer, coordinator, verifier, escrow, token, processor, circuitId, policy,
    policyHash, domain, tokenSymbol, tokenAbi, write, jobEvents, processorSource, stop() {} };
}
