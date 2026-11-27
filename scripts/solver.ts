import { setTimeout as wait } from "node:timers/promises";
import {
  createPublicClient, createWalletClient, decodeFunctionData, defineChain, getAddress, http,
  isAddressEqual, parseAbi, parseEventLogs, parseUnits,
} from "viem";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bidTypes, identifyPayment, invoiceCapability, leaseTypes, seconds, submitAbi, submittedEvent, transferEvent } from "../src/solver-protocol.ts";

const [coordinator, name = "Independent Solver", fee = "2.75", eta = "25", strategy = "logs"] = process.argv.slice(2);
const etaSeconds = Number(eta);
if (!coordinator || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(coordinator)
  || !name.trim() || name.length > 60 || !/^\d{1,2}\.\d{2}$/.test(fee) || !Number(fee)
  || !Number.isInteger(etaSeconds) || etaSeconds < 1 || etaSeconds > 7200
  || !["logs", "receipts", "transactions"].includes(strategy)) {
  throw new Error("Usage: npm run solver -- http://127.0.0.1:4176 \"Solver Name\" 2.75 25 logs");
}
const configuredKey = process.env.SOLVER_PRIVATE_KEY;
if (configuredKey && !/^0x[\da-f]{64}$/i.test(configuredKey)) throw new Error("SOLVER_PRIVATE_KEY must be a 32-byte hex key.");
const signer = privateKeyToAccount(configuredKey ? configuredKey as Hex : generatePrivateKey());
const solver = signer.address;
const quotedFee = parseUnits(fee, 6);

type Catalog = { rpcUrl: string; chainId: number; token: Address; escrow: Address };
type QueueItem = {
  id: Hex; state: "open" | "awarded"; capability: typeof invoiceCapability; recipient: Address;
  startBlock: string; endBlock: string; deadline: number; maxFee: string;
};
type Result = { transaction: Hex; logIndex: number; submission: Hex };

async function request(path: string, body?: unknown) {
  return fetch(coordinator + path, {
    signal: AbortSignal.timeout(35000),
    ...(body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
  });
}

const response = await request("/api/catalog");
if (!response.ok) throw new Error("The solver could not read the local coordinator.");
const catalog = await response.json() as Catalog;
if (catalog.chainId !== 31337 || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(catalog.rpcUrl)) {
  throw new Error("Start this demo solver with a loopback test chain.");
}
const chain = defineChain({
  id: catalog.chainId, name: "Local chain", nativeCurrency: { name: "Test gas", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [catalog.rpcUrl] } },
});
const transport = http(undefined, { timeout: 25000, retryCount: 0 });
const client = createPublicClient({ chain, transport, pollingInterval: 100 });
const wallet = createWalletClient({ chain, transport, account: signer });
const domain = { name: "AgentIntents", version: "1", chainId: catalog.chainId, verifyingContract: getAddress(catalog.escrow) };
const bids = new Map<Hex, number>();
const submissions = new Map<Hex, { result: Result; expires: number }>();
const transferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
let nextHeartbeat = 0;
let leaseRequest: Promise<void> | undefined;

async function register() {
  const validUntil = seconds() + 45;
  const terms = { solver, name: name.trim(), capability: invoiceCapability };
  const signature = await signer.signTypedData({
    domain, types: leaseTypes, primaryType: "SolverLease", message: { ...terms, validUntil: BigInt(validUntil) },
  });
  const response = await request("/api/solvers", { ...terms, validUntil, signature });
  if (!response.ok) throw new Error("Coordinator declined the signed availability lease");
  nextHeartbeat = seconds() + 12;
}

function refreshLease() {
  leaseRequest ??= register().finally(() => { leaseRequest = undefined; });
  return leaseRequest;
}

async function quote(job: QueueItem) {
  if (bids.has(job.id) || quotedFee > BigInt(job.maxFee) || seconds() + etaSeconds + 1 >= job.deadline) return;
  const offer = { intentId: job.id, solver, fee: quotedFee, etaSeconds, validUntil: BigInt(job.deadline) };
  const signature = await signer.signTypedData({ domain, types: bidTypes, primaryType: "Bid", message: offer });
  const response = await request("/api/intents/" + job.id + "/bids", {
    solver, fee: quotedFee.toString(), etaSeconds, validUntil: job.deadline, signature,
  });
  if (response.ok || response.status === 409) bids.set(job.id, job.deadline);
}

async function discoverPayment(job: QueueItem) {
  const fromBlock = BigInt(job.startBlock);
  const toBlock = BigInt(job.endBlock);
  if (strategy === "logs") {
    const logs = await client.getLogs({ address: catalog.token, event: transferEvent, args: { to: job.recipient }, fromBlock, toBlock });
    const match = logs.find((log) => log.transactionHash && log.logIndex !== null);
    if (match?.transactionHash && match.logIndex !== null) return { transaction: match.transactionHash, logIndex: match.logIndex };
    return;
  }

  for (let height = fromBlock; height <= toBlock; height++) {
    const block = await client.getBlock({ blockNumber: height, includeTransactions: true });
    for (const tx of block.transactions) {
      if (strategy === "transactions") {
        if (!tx.to || !isAddressEqual(tx.to, catalog.token)) continue;
        try {
          const call = decodeFunctionData({ abi: transferAbi, data: tx.input });
          if (!isAddressEqual(call.args[0], job.recipient)) continue;
        } catch {
          continue;
        }
      }
      const receipt = await client.getTransactionReceipt({ hash: tx.hash });
      const match = parseEventLogs({ abi: [transferEvent], eventName: "Transfer", logs: receipt.logs })
        .find((log) => isAddressEqual(log.address, catalog.token) && isAddressEqual(log.args.to, job.recipient));
      if (match) return { transaction: tx.hash, logIndex: match.logIndex };
    }
  }
}

async function deliver(job: QueueItem) {
  let record = submissions.get(job.id);
  if (!record) {
    const evidence = await discoverPayment(job);
    if (!evidence) return;
    const paymentId = identifyPayment(evidence.transaction, evidence.logIndex);
    const existing = await client.getLogs({
      address: catalog.escrow, event: submittedEvent, args: { id: job.id, paymentId }, fromBlock: BigInt(job.startBlock),
    });
    const submission = existing[0]?.transactionHash ?? await wallet.writeContract({
      address: catalog.escrow, abi: submitAbi, functionName: "submit", args: [job.id, paymentId],
    });
    record = { result: { ...evidence, submission }, expires: job.deadline };
    submissions.set(job.id, record);
  }
  const receipt = await client.waitForTransactionReceipt({ hash: record.result.submission });
  if (receipt.status !== "success") {
    submissions.delete(job.id);
    throw new Error("The solver submission reverted");
  }
  await request("/api/intents/" + job.id + "/results", record.result);
}

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { shuttingDown = true; });
const heartbeat = setInterval(() => {
  if (seconds() >= nextHeartbeat) void refreshLease().catch(reportRetry);
}, 3000).unref();
function reportRetry(error: unknown) {
  console.error(name + " will retry: " + (error instanceof Error ? error.message.split("\n")[0] : "request failed"));
}
console.log(name + " · " + solver);
while (!shuttingDown) {
  try {
    if (seconds() >= nextHeartbeat) await refreshLease();
    const feedResponse = await request("/api/solvers/" + solver + "/jobs");
    if (feedResponse.status === 403) { nextHeartbeat = 0; }
    if (feedResponse.ok) {
      const jobs = await feedResponse.json() as QueueItem[];
      const eligible = jobs.filter((job) => job.capability === invoiceCapability);
      await Promise.all(eligible.filter((job) => job.state === "open").map((job) => quote(job).catch(reportRetry)));
      for (const job of eligible.filter((job) => job.state === "awarded")) await deliver(job).catch(reportRetry);
    }
    const now = seconds();
    for (const [id, expiry] of bids) if (expiry <= now) bids.delete(id);
    for (const [id, record] of submissions) if (record.expires <= now) submissions.delete(id);
    await wait(120);
  } catch (error) {
    reportRetry(error);
    await wait(750);
  }
}
clearInterval(heartbeat);
