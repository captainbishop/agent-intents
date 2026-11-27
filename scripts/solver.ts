import { setTimeout as wait } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  createPublicClient, createWalletClient, decodeFunctionData, defineChain, getAddress, http,
  isAddressEqual, parseAbi, parseEventLogs, parseUnits,
} from "viem";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bidTypes, feedTypes, identifyPayment, leaseTypes, matchesOpenedReceipt, seconds, submitAbi, submittedEvent, transferEvent } from "../src/solver-protocol.ts";
import type { SolverResult } from "../src/solver-protocol.ts";
import { capabilitySchema, identifyArtifact, invoiceCapability, requiredReview, solveArtifact, workCommitment } from "../src/work.ts";
import type { Work } from "../src/work.ts";
import { commissionWorkSchema, reportSchema } from "../src/catalog.ts";

const [coordinator, name = "Independent Solver", fee = "2.75", eta = "25", strategy = "logs", advertised = invoiceCapability] = process.argv.slice(2);
const capabilityList = [...new Set(advertised.split(","))].map((item) => capabilitySchema.parse(item));
const suppliedFile = process.env.SOLVER_JOB_FILE;
const supplied = suppliedFile ? z.object({ work: commissionWorkSchema, artifact: reportSchema }).strict()
  .parse(JSON.parse(await readFile(suppliedFile, "utf8"))) : undefined;
for (const capability of capabilityList) {
  if (capability.startsWith("commission.") && capability !== supplied?.work.capability) {
    throw new Error("Custom work requires a matching SOLVER_JOB_FILE.");
  }
}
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
  id: Hex; state: "open" | "awarded"; work: Work;
  funding: Hex; startBlock: string; endBlock?: string; deadline: number; maxFee: string;
};

async function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(coordinator + path, {
    signal: AbortSignal.timeout(35000),
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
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
const submissions = new Map<Hex, { result: SolverResult; expires: number }>();
const committedSpecs = new Map<Hex, Hex>();
const transferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
let nextHeartbeat = 0;
let leaseRequest: Promise<void> | undefined;
let feedHeaders: Record<string, string> = {};

async function register() {
  const validUntil = seconds() + 45;
  await Promise.all(capabilityList.map(async (capability) => {
    const terms = { solver, name: name.trim(), capability };
    const signature = await signer.signTypedData({
      domain, types: leaseTypes, primaryType: "SolverLease", message: { ...terms, validUntil: BigInt(validUntil) },
    });
    const response = await request("/api/solvers", { ...terms, validUntil, signature });
    if (!response.ok) throw new Error("Coordinator declined the signed availability lease");
  }));
  const feedSignature = await signer.signTypedData({
    domain, types: feedTypes, primaryType: "SolverFeed", message: { solver, validUntil: BigInt(validUntil) },
  });
  feedHeaders = { "X-Solver-Expires": String(validUntil), "X-Solver-Proof": feedSignature };
  nextHeartbeat = seconds() + 12;
}

function refreshLease() {
  leaseRequest ??= register().finally(() => { leaseRequest = undefined; });
  return leaseRequest;
}

async function verifiedWork(job: QueueItem) {
  const hash = workCommitment(job.work);
  const previous = committedSpecs.get(job.id);
  if (previous) return previous === hash;
  const receipt = await client.getTransactionReceipt({ hash: job.funding });
  if (!matchesOpenedReceipt(receipt, catalog.escrow, job.id, hash, requiredReview(job.work))) return false;
  committedSpecs.set(job.id, hash);
  return true;
}

function deliverable(work: Work) {
  if (supplied && supplied.work.capability === work.capability && workCommitment(supplied.work) === workCommitment(work)) {
    return supplied.artifact;
  }
  return solveArtifact(work);
}

async function quote(job: QueueItem) {
  if (bids.has(job.id) || quotedFee > BigInt(job.maxFee) || seconds() + etaSeconds + 1 >= job.deadline) return;
  if (job.work.capability !== invoiceCapability && !deliverable(job.work)) return;
  if (!await verifiedWork(job)) return;
  const offer = { intentId: job.id, solver, fee: quotedFee, etaSeconds, validUntil: BigInt(job.deadline) };
  const signature = await signer.signTypedData({ domain, types: bidTypes, primaryType: "Bid", message: offer });
  const response = await request("/api/intents/" + job.id + "/bids", {
    solver, fee: quotedFee.toString(), etaSeconds, validUntil: job.deadline, signature,
  });
  if (response.ok || response.status === 409) bids.set(job.id, job.deadline);
}

async function discoverPayment(job: QueueItem) {
  if (job.work.capability !== invoiceCapability || job.endBlock === undefined) return;
  const { recipient } = job.work;
  const fromBlock = BigInt(job.startBlock);
  const toBlock = BigInt(job.endBlock);
  if (strategy === "logs") {
    const logs = await client.getLogs({ address: catalog.token, event: transferEvent, args: { to: recipient }, fromBlock, toBlock });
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
          if (!isAddressEqual(call.args[0], recipient)) continue;
        } catch {
          continue;
        }
      }
      const receipt = await client.getTransactionReceipt({ hash: tx.hash });
      const match = parseEventLogs({ abi: [transferEvent], eventName: "Transfer", logs: receipt.logs })
        .find((log) => isAddressEqual(log.address, catalog.token) && isAddressEqual(log.args.to, recipient));
      if (match) return { transaction: tx.hash, logIndex: match.logIndex };
    }
  }
}

async function deliver(job: QueueItem) {
  let record = submissions.get(job.id);
  if (!record) {
    if (!await verifiedWork(job)) return;
    const artifact = job.work.capability === invoiceCapability ? undefined : deliverable(job.work);
    const evidence = job.work.capability === invoiceCapability ? await discoverPayment(job) : artifact ? { artifact } : undefined;
    if (!evidence) return;
    const resultId = "artifact" in evidence ? identifyArtifact(job.id, evidence.artifact) :
      identifyPayment(evidence.transaction, evidence.logIndex);
    const existing = await client.getLogs({
      address: catalog.escrow, event: submittedEvent, args: { id: job.id, resultId }, fromBlock: BigInt(job.startBlock),
    });
    const submission = existing[0]?.transactionHash ?? await wallet.writeContract({
      address: catalog.escrow, abi: submitAbi, functionName: "submit", args: [job.id, resultId],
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
    const feedResponse = await request("/api/solvers/" + solver + "/jobs", undefined, feedHeaders);
    if (feedResponse.status === 403) { nextHeartbeat = 0; }
    if (feedResponse.ok) {
      const jobs = await feedResponse.json() as QueueItem[];
      const eligible = jobs.filter((job) => capabilityList.includes(job.work.capability));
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
