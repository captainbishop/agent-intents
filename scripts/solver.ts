import { setTimeout as wait } from "node:timers/promises";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  createPublicClient, createWalletClient, decodeFunctionData, defineChain, getAddress, http,
  isAddress, isAddressEqual, parseAbi, parseEventLogs, parseUnits,
} from "viem";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bidTypes, feedTypes, identifyPayment, leaseTypes, matchesOpenedReceipt, paymentRequiredTypes, resultProofTypes, seconds, submitAbi, submittedEvent, transferEvent } from "../web/lib/solver-protocol.ts";
import type { SolverResult } from "../web/lib/solver-protocol.ts";
import { acceptsArtifact, artifactSchema, capabilitySchema, extractCapability, identifyArtifact, invoiceCapability, requiredReview, solveArtifact, workCommitment } from "../web/lib/work.ts";
import type { Work } from "../web/lib/work.ts";
import { commissionWorkSchema, reportSchema } from "../web/lib/catalog.ts";
import { A2aDispatchStopped, loadA2aProvider } from "../web/lib/a2a.ts";
import { ProviderHttpError, providerJson } from "../web/lib/provider-http.ts";
import { logBlockRanges, xLayerNetworkSchema, xLayerNetworks } from "../web/lib/xlayer-rpc.ts";

const [coordinatorAddress, name = "Independent Solver", fee = "2.75", eta = "25", strategy = "logs", advertised = invoiceCapability] = process.argv.slice(2);
const coordinatorUrl = URL.parse(coordinatorAddress ?? "");
const localCoordinator = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(coordinatorAddress ?? "");
const capabilityList = [...new Set(advertised.split(","))].map((item) => capabilitySchema.parse(item));
const etaSeconds = Number(eta);
if (!coordinatorUrl || (coordinatorUrl.protocol !== "https:" && !localCoordinator) || coordinatorUrl.href !== coordinatorUrl.origin + "/"
  || !name.trim() || name.length > 60 || !/^\d{1,2}\.\d{2}$/.test(fee) || !Number(fee)
  || !Number.isInteger(etaSeconds) || etaSeconds < 1 || etaSeconds > 7200
  || !["logs", "receipts", "transactions"].includes(strategy)) {
  throw new Error('Run npm run solver -- <coordinator origin> "Solver Name" 2.75 25 logs. Use HTTPS or the local 127.0.0.1 address.');
}
const coordinator = coordinatorUrl.origin;
const configuredKey = process.env.SOLVER_PRIVATE_KEY;
if (configuredKey && !/^0x[\da-f]{64}$/i.test(configuredKey)) throw new Error("SOLVER_PRIVATE_KEY must be a 32-byte hex key.");
const signer = privateKeyToAccount(configuredKey ? configuredKey as Hex : generatePrivateKey());
const solver = signer.address;
const quotedFee = parseUnits(fee, 6);

type Catalog = { rpcUrl?: string; chainId: number; testFixtures: boolean; token: Address; escrow: Address };
type QueueItem = {
  id: Hex; state: "open" | "awarded"; capability: Work["capability"]; work?: Work; specHash: Hex; buyerReview: boolean;
  funding: Hex; award?: Hex; startBlock: string; endBlock?: string; deadline: number; maxFee: string;
};
type PendingResult = { result: SolverResult; proof: Hex; expires: number };

async function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(coordinator + path, {
    signal: AbortSignal.timeout(35000),
    redirect: "error",
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
}

const response = await request("/api/catalog");
if (!response.ok) throw new Error("The solver could not read the coordinator.");
const catalog = await response.json() as Catalog;
const fixtures = localCoordinator && catalog.testFixtures === true && catalog.chainId === 31337;
const network = xLayerNetworkSchema.safeParse(fixtures ? undefined : process.env.SOLVER_XLAYER_NETWORK);
if (!network.success) throw new Error("Set SOLVER_XLAYER_NETWORK to mainnet or testnet.");
const profile = xLayerNetworks[network.data];
const live = catalog.testFixtures === false;
if (live && catalog.chainId !== profile.chainId) throw new Error("The coordinator chain must match SOLVER_XLAYER_NETWORK (" + profile.network + ").");
const suppliedFile = fixtures ? process.env.SOLVER_JOB_FILE : undefined;
const supplied = suppliedFile ? z.object({ work: commissionWorkSchema, artifact: reportSchema }).strict()
  .parse(JSON.parse(await readFile(suppliedFile, "utf8"))) : undefined;
const executor = live || (fixtures && process.argv.includes("--integration-executor")) ? process.env.SOLVER_EXECUTOR_URL : undefined;
const executorUrl = executor ? new URL(executor) : undefined;
const a2aFile = live ? process.env.SOLVER_A2A_FILE : undefined;
if (executorUrl && a2aFile) throw new Error("Configure one executor per solver wallet.");
const hasExecutor = Boolean(executorUrl || a2aFile);
for (const capability of capabilityList) {
  if (capability.startsWith("commission.") && !hasExecutor && capability !== supplied?.work.capability) {
    throw new Error("Connect an executor for this capability.");
  }
}
const rpcUrl = live ? process.env.SOLVER_XLAYER_RPC_URL : catalog.rpcUrl;
if ((!live && !fixtures) || !rpcUrl ||
  (live ? !/^https:\/\//i.test(rpcUrl) : !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(rpcUrl))) {
  throw new Error("Configure the solver RPC for the coordinator’s chain.");
}
if (live && (!configuredKey || !hasExecutor || supplied || capabilityList.includes(invoiceCapability))) {
  throw new Error("Live solvers need a persistent wallet, supported capabilities, and an agent executor.");
}
const configuredState = process.env.SOLVER_STATE_DIR;
if (live && !configuredState) throw new Error("Set SOLVER_STATE_DIR to a private directory outside the repository.");
const solverState = live && configuredState ? (await import("../web/lib/repository.ts")).privateStateDirectory(configuredState) : undefined;
const swarm = a2aFile ? await loadA2aProvider(a2aFile, capabilityList, process.env.SOLVER_A2A_TOKEN) : undefined;
const pinnedEscrow = process.env.SOLVER_XLAYER_ESCROW;
if (live && (!pinnedEscrow || !isAddress(pinnedEscrow) || !isAddressEqual(pinnedEscrow, catalog.escrow))) {
  throw new Error("The coordinator escrow does not match SOLVER_XLAYER_ESCROW.");
}
if (executorUrl && (executorUrl.username || executorUrl.password || executorUrl.hash ||
  (live ? executorUrl.protocol !== "https:" : (executorUrl.protocol !== "http:" || executorUrl.hostname !== "127.0.0.1")))) {
  throw new Error("Use an HTTPS executor in the live workspace and a loopback executor in integration tests.");
}
const chain = defineChain({
  id: catalog.chainId, name: live ? profile.network : "Integration test chain",
  nativeCurrency: { name: live ? "OKB" : "Test gas", symbol: live ? "OKB" : "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
});
const transport = http(undefined, { timeout: 25000, retryCount: 0 });
const client = createPublicClient({ chain, transport, pollingInterval: 100, ccipRead: false });
const rpcChainId = await client.getChainId().catch(() => undefined);
if (rpcChainId !== catalog.chainId) throw new Error("Could not verify the solver RPC chain ID.");
const wallet = createWalletClient({ chain, transport, account: signer });
const domain = { name: "AgentIntents", version: "1", chainId: catalog.chainId, verifyingContract: getAddress(catalog.escrow) };
const bids = new Map<Hex, number>();
const submissions = new Map<Hex, PendingResult>();
const stoppedDispatches = new Map<Hex, number>();
const committedSpecs = new Map<Hex, Hex>();
const verifiedAwards = new Map<Hex, bigint>();
const generated = new Map<Hex, z.infer<typeof artifactSchema>>();
const executorRecordSchema = z.union([artifactSchema, z.object({ kind: z.literal("payment-required") }).strict()]);
const transferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
const awardAbi = parseAbi(["event SolverAwarded(bytes32 indexed id, address indexed solver, uint256 fee)"]);
let nextHeartbeat = 0;
let leaseRequest: Promise<void> | undefined;
let feedProof: { headers: Record<string, string>; validUntil: number } | undefined;
let paymentPaused = false;

async function register() {
  if (paymentPaused) return;
  await swarm?.refresh();
  if (paymentPaused) return;
  const validUntil = seconds() + 45;
  await Promise.all(capabilityList.map(async (capability) => {
    const terms = { solver, name: name.trim(), capability };
    const signature = await signer.signTypedData({
      domain, types: leaseTypes, primaryType: "SolverLease", message: { ...terms, validUntil: BigInt(validUntil) },
    });
    const response = await request("/api/solvers", { ...terms, validUntil, signature });
    if (!response.ok) throw new Error("Coordinator declined the signed availability lease");
  }));
}

async function signedFeedHeaders() {
  if (feedProof && feedProof.validUntil > seconds() + 20) return feedProof.headers;
  const validUntil = seconds() + 45;
  const signature = await signer.signTypedData({
    domain, types: feedTypes, primaryType: "SolverFeed", message: { solver, validUntil: BigInt(validUntil) },
  });
  const headers = { "X-Solver-Expires": String(validUntil), "X-Solver-Proof": signature };
  feedProof = { headers, validUntil };
  return headers;
}

function refreshLease() {
  leaseRequest ??= register().finally(() => {
    nextHeartbeat = seconds() + 12;
    leaseRequest = undefined;
  });
  return leaseRequest;
}

async function reportPaymentRequired(job: QueueItem) {
  paymentPaused = true;
  const validUntil = seconds() + 45;
  const signature = await signer.signTypedData({ domain, types: paymentRequiredTypes, primaryType: "PaymentRequired",
    message: { intentId: job.id, validUntil: BigInt(validUntil) } });
  const response = await request("/api/intents/" + job.id + "/payment-required", { validUntil, signature });
  if (!response.ok) throw new Error("Coordinator declined the signed payment notice.");
  stoppedDispatches.set(job.id, job.deadline);
  console.error(name + " paused new offers because its provider requires payment.");
}

async function saveExecutorRecord(path: string, record: z.infer<typeof executorRecordSchema>) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function verifiedWork(job: QueueItem) {
  const hash = job.specHash;
  if (job.work && (job.work.capability !== job.capability || workCommitment(job.work) !== hash ||
    requiredReview(job.work) !== job.buyerReview)) return false;
  const previous = committedSpecs.get(job.id);
  if (previous) return previous === hash;
  const receipt = await client.getTransactionReceipt({ hash: job.funding });
  if (!matchesOpenedReceipt(receipt, catalog.escrow, job.id, hash, job.buyerReview)) return false;
  committedSpecs.set(job.id, hash);
  return true;
}

function deliverable(work: Work) {
  if (supplied && supplied.work.capability === work.capability && workCommitment(supplied.work) === workCommitment(work)) {
    return supplied.artifact;
  }
  if (!live) return solveArtifact(work);
}

async function requestDeliverable(job: QueueItem, work: Work) {
  if (!hasExecutor) return deliverable(work);
  const previous = generated.get(job.id);
  if (previous) return previous;
  if (!/^0x[\da-f]{64}$/.test(job.id)) return;
  const artifactPath = solverState && join(solverState, solver + "." + job.id + ".json");
  if (artifactPath) {
    const stored = await readFile(artifactPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stored) {
      const artifact = executorRecordSchema.parse(JSON.parse(stored));
      if (artifact.kind === "payment-required") throw new ProviderHttpError(402);
      if (!acceptsArtifact(work, artifact)) throw new Error("The saved deliverable does not match this job.");
      return artifact;
    }
  }
  if (swarm && artifactPath) return swarm.execute(job, work, artifactPath + ".a2a.json", !paymentPaused);
  if (paymentPaused) throw new ProviderHttpError(402);
  const timeLeft = (job.deadline - seconds() - 5) * 1000;
  if (timeLeft <= 0) return;
  const token = live ? process.env.SOLVER_EXECUTOR_TOKEN : undefined;
  try {
    const result = executorUrl ? await providerJson(executorUrl, {
        method: "POST", signal: AbortSignal.timeout(timeLeft),
        headers: { "Content-Type": "application/json", "Idempotency-Key": job.id,
          ...(token ? { Authorization: "Bearer " + token } : {}) },
        body: JSON.stringify({ id: job.id, work, deadline: job.deadline }),
      }) : undefined;
    if (result === undefined) return;
    const artifact = artifactSchema.parse(result);
    if (!acceptsArtifact(work, artifact)) throw new Error("The deliverable does not match this job.");
    if (artifactPath) await saveExecutorRecord(artifactPath, artifact);
    generated.set(job.id, artifact);
    return artifact;
  } catch (error) {
    if (error instanceof ProviderHttpError && error.status === 402) {
      if (artifactPath) await saveExecutorRecord(artifactPath, { kind: "payment-required" }).catch(() => {});
      throw error;
    }
    throw new Error("The agent executor did not return a valid deliverable.");
  }
}

async function quote(job: QueueItem) {
  if (bids.has(job.id) || quotedFee > BigInt(job.maxFee) || seconds() + etaSeconds + 1 >= job.deadline) return;
  if (!hasExecutor && (job.work ? job.work.capability !== invoiceCapability && !deliverable(job.work) : job.capability !== extractCapability)) return;
  if (!await verifiedWork(job)) return;
  await swarm?.refresh();
  const offer = { intentId: job.id, solver, fee: quotedFee, etaSeconds, validUntil: BigInt(job.deadline) };
  const signature = await signer.signTypedData({ domain, types: bidTypes, primaryType: "Bid", message: offer });
  const response = await request("/api/intents/" + job.id + "/bids", {
    solver, fee: quotedFee.toString(), etaSeconds, validUntil: job.deadline, signature,
  });
  if (response.ok || response.status === 409) bids.set(job.id, job.deadline);
}

async function discoverPayment(job: QueueItem) {
  if (job.work?.capability !== invoiceCapability || job.endBlock === undefined) return;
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
  const work = job.work;
  if (!work) return;
  let record = submissions.get(job.id);
  if (!record) {
    if (!await verifiedWork(job)) return;
    if (hasExecutor && !verifiedAwards.has(job.id)) {
      if (!job.award) return;
      const receipt = await client.getTransactionReceipt({ hash: job.award });
      if (receipt.status !== "success" || !parseEventLogs({ abi: awardAbi, logs: receipt.logs }).some((log) =>
        isAddressEqual(log.address, catalog.escrow) && log.args.id === job.id && isAddressEqual(log.args.solver, solver))) return;
      verifiedAwards.set(job.id, receipt.blockNumber);
    }
    const artifact = work.capability === invoiceCapability ? undefined : await requestDeliverable(job, work);
    const evidence = work.capability === invoiceCapability ? await discoverPayment(job) : artifact ? { artifact } : undefined;
    if (!evidence) return;
    const resultId = "artifact" in evidence ? identifyArtifact(job.id, evidence.artifact) :
      identifyPayment(evidence.transaction, evidence.logIndex);
    let existing: Hex | undefined;
    const from = verifiedAwards.get(job.id) ?? BigInt(job.startBlock);
    for (const range of logBlockRanges(from, await client.getBlockNumber({ cacheTime: 0 }))) {
      const [submitted] = await client.getLogs({
        address: catalog.escrow, event: submittedEvent, args: { id: job.id, resultId }, ...range,
      });
      if (submitted?.transactionHash) { existing = submitted.transactionHash; break; }
    }
    const submission = existing ?? await wallet.writeContract({
      address: catalog.escrow, abi: submitAbi, functionName: "submit", args: [job.id, resultId],
    });
    const proof = await signer.signTypedData({ domain, types: resultProofTypes, primaryType: "SolverResult",
      message: { intentId: job.id, submission, resultId } });
    record = { result: { ...evidence, submission }, proof, expires: job.deadline };
    submissions.set(job.id, record);
  }
  await publishResult(job.id, record);
}

async function publishResult(id: Hex, record: PendingResult) {
  const receipt = await client.waitForTransactionReceipt({ hash: record.result.submission });
  if (receipt.status !== "success") {
    submissions.delete(id);
    throw new Error("The solver submission reverted");
  }
  const response = await request("/api/intents/" + id + "/results", record.result, { "X-Solver-Result-Proof": record.proof });
  if (!response.ok) throw new Error("The coordinator has not accepted the result.");
  submissions.delete(id);
}

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { shuttingDown = true; });
const heartbeat = setInterval(() => {
  if (seconds() >= nextHeartbeat) void refreshLease().catch(reportRetry);
}, 3000).unref();
function reportRetry(error: unknown) {
  const reason = live || !(error instanceof Error) ? "request failed" : error.message.split("\n")[0];
  console.error(name + " will retry: " + reason);
}
console.log(name + " · " + solver);
let delivery: Promise<void> | undefined;
while (!shuttingDown) {
  try {
    if (hasExecutor && !delivery) {
      const pending = Array.from(submissions).find(([, result]) => result.expires > seconds());
      if (pending) delivery = publishResult(...pending).catch(reportRetry).finally(() => { delivery = undefined; });
    }
    if (seconds() >= nextHeartbeat) {
      if (swarm) void refreshLease().catch(reportRetry);
      else await refreshLease();
    }
    const feedResponse = await request("/api/solvers/" + solver + "/jobs", undefined, await signedFeedHeaders());
    if (!live && feedResponse.status === 403) { nextHeartbeat = 0; }
    if (feedResponse.ok) {
      const jobs = await feedResponse.json() as QueueItem[];
      const eligible = jobs.filter((job) => capabilityList.includes(job.capability));
      const open = eligible.filter((job) => job.state === "open");
      const awarded = eligible.filter((job) => job.state === "awarded" && !stoppedDispatches.has(job.id));
      if (hasExecutor) {
        if (!delivery && awarded.length) {
          const job = awarded[0];
          delivery = deliver(job).catch((error: unknown) => {
            if (error instanceof ProviderHttpError && error.status === 402) return reportPaymentRequired(job).catch(reportRetry);
            if (error instanceof A2aDispatchStopped) {
              stoppedDispatches.set(job.id, job.deadline);
              console.error(name + " · " + job.id + " · " + error.message);
            } else reportRetry(error);
          }).finally(() => { delivery = undefined; });
        } else if (!paymentPaused && !delivery && open.length && !open.some((job) => bids.has(job.id))) {
          await quote(open[0]).catch(reportRetry);
        }
      } else {
        await Promise.all(open.map((job) => quote(job).catch(reportRetry)));
        for (const job of awarded) await deliver(job).catch(reportRetry);
      }
    }
    const now = seconds();
    for (const [id, expiry] of bids) if (expiry <= now) {
      bids.delete(id);
      generated.delete(id);
      committedSpecs.delete(id);
      verifiedAwards.delete(id);
    }
    for (const [id, record] of submissions) if (record.expires <= now) submissions.delete(id);
    for (const [id, deadline] of stoppedDispatches) if (deadline <= now) stoppedDispatches.delete(id);
    await wait(live ? 1000 : 120);
  } catch (error) {
    reportRetry(error);
    await wait(750);
  }
}
clearInterval(heartbeat);
