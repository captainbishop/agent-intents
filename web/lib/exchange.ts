import { setTimeout as wait } from "node:timers/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { BaseError, ContractFunctionRevertedError, getAddress, hashTypedData, isAddressEqual, keccak256, parseEventLogs, stringToHex, verifyTypedData } from "viem";
import type { Address, ContractFunctionArgs, Hex, LocalAccount, PublicClient, TransactionReceipt } from "viem";
import { RevertedTransaction, escrowAbi, evidenceTypes, intentTypes } from "./contracts.ts";
import type { startChain } from "../../test/fixtures/chain.ts";
import type { connectLiveChain } from "./live-chain.ts";
import { bidTypes, feedTypes, identifyPayment, leaseTypes, matchesOpenedReceipt, paymentRequiredTypes, resultProofTypes, seconds, transferEvent } from "./solver-protocol.ts";
import type { SolverLease, SolverOffer, SolverResult } from "./solver-protocol.ts";
import { rankOffers, selectionModes, weights } from "./selection.ts";
import type { Selection, TrackRecord } from "./selection.ts";
import { capabilities, checkArtifact, extractCapability, identifyArtifact, invoice, invoiceCapability, requiredReview, targetValue, workCommitment } from "./work.ts";
import type { Artifact, Capability, Work, WorkCheck, WorkRequest } from "./work.ts";
import { draftingCapability, draftingWork } from "./handoff.ts";
import type { CommunicationHandoff } from "./handoff.ts";
const baseUnitsPerCent = 10000n;
const dollars = (amount: bigint) => (amount / 1000000n).toString() + "." + (amount % 1000000n / baseUnitsPerCent).toString().padStart(2, "0");

export type Chain = Awaited<ReturnType<typeof startChain>> | Awaited<ReturnType<typeof connectLiveChain>>;
type JobStatus = "funding" | "funding_failed" | "matching" | "awarded" | "verifying" | "awaiting_review" | "paid" | "refunded" | "no_match" | "interrupted";
type Activity = { kind: JobStatus; time: number };
type Offer = {
  name: string;
  intentId: Hex;
  solver: Address;
  fee: bigint;
  etaSeconds: number;
  validUntil: bigint;
  signature: Hex;
};
type RankedOffer = Offer & { score: number; history: TrackRecord };
type ExcludedBid = Pick<Offer, "name" | "solver"> & {
  reason: "provider_unavailable" | "offer_expired" | "too_late";
};
type Settlement = { paid: string; refunded: string; transaction: Hex; gasUsed: string };
type VerifiedEvidence = { resultId: Hex; submission: Hex } & (
  { transaction: Hex; logIndex: number; actual: string } |
  { artifact: Artifact; checks: WorkCheck[] }
);
type Handoff = { brief: CommunicationHandoff; maxFee: string; deadline: number; reviewKey?: Buffer };
type Step = { handoff: CommunicationHandoff } | { parent: Hex; deadline?: number };
type FundingTerms = ContractFunctionArgs<typeof escrowAbi, "nonpayable", "open">;
type Job = {
  id: Hex;
  work: Work;
  specHash: Hex;
  reviewKey?: Buffer;
  status: JobStatus;
  selection: Selection;
  openedAt: number;
  deadline: number;
  startBlock: bigint;
  searchEnd?: bigint;
  budget: bigint;
  funding: Hex;
  pendingOpen?: FundingTerms;
  activities: Activity[];
  bids: Map<Address, Offer>;
  acceptingBids: boolean;
  refundPromise?: Promise<boolean>;
  expiryTimer?: NodeJS.Timeout;
  auctionTimer?: NodeJS.Timeout;
  handoffTimer?: NodeJS.Timeout;
  handoff?: Handoff;
  parent?: Hex;
  auctionClosesAt?: number;
  requestId?: string;
  requestHash?: Hex;
  reviewDecision?: boolean;
  verification?: Promise<boolean>;
  ranking?: RankedOffer[];
  excludedBids?: ExcludedBid[];
  winner?: RankedOffer;
  award?: Hex;
  evidence?: VerifiedEvidence;
  paymentRequiredAt?: number;
  policyEvaluated?: boolean;
  settlement?: Settlement;
};
type Profile = Pick<SolverLease, "name" | "capability" | "validUntil">;
type StoredJob = Omit<Job, "expiryTimer" | "auctionTimer" | "handoffTimer" | "refundPromise" | "verification">;
export type ExchangeSnapshot = {
  jobs: StoredJob[];
  nonce: bigint;
  trackRecords: Map<Capability, Map<Address, TrackRecord>>;
  providerApprovals?: Map<Address, Capability[]>;
};

const showBid = (bid: RankedOffer) => ({
  name: bid.name, fee: dollars(bid.fee), etaSeconds: bid.etaSeconds, solver: bid.solver,
  score: bid.score / 100, history: bid.history,
});

export class NoAvailableSolver extends Error {}
export class DuplicateRequest extends Error {}
export class DraftUnavailable extends Error {}
class AwardSkipped extends Error {
  readonly reason?: ExcludedBid["reason"];

  constructor(reason?: ExcludedBid["reason"]) {
    super("The award was skipped before sending.");
    this.reason = reason;
  }
}

export function createExchange(chain: Chain, bidWindowMs: number, restored?: ExchangeSnapshot, live?: {
  save(state: ExchangeSnapshot): void;
  allowlist: Record<Address, Capability[]>;
}) {
  const jobs = new Map<Hex, Job>(restored?.jobs.map((job) => [job.id, job]));
  const handoffJobs = new Map<Hex, Job>();
  const leaseCutoffs = new Map<Address, number>();
  for (const job of jobs.values()) {
    if (job.parent) handoffJobs.set(job.parent, job);
    if (job.winner && job.paymentRequiredAt && job.paymentRequiredAt + 60 > seconds()) {
      const { solver } = job.winner;
      leaseCutoffs.set(solver, Math.max(leaseCutoffs.get(solver) ?? 0, job.paymentRequiredAt + 60));
    }
  }
  const registry = new Map<Address, Map<Capability, Profile>>();
  const providerApprovals = new Map(restored?.providerApprovals);
  const funding = new Map<Address, Promise<void>>();
  const trackRecords = restored?.trackRecords ?? new Map<Capability, Map<Address, TrackRecord>>(
    capabilities.map((capability) => [capability, new Map()]),
  );
  const liveChain = "jobEvents" in chain ? chain : undefined;
  const receipts: Pick<PublicClient, "getTransactionReceipt"> = chain.publicClient;
  let nextNonce = restored?.nonce ?? (live ? BigInt("0x" + randomBytes(16).toString("hex")) : 0n);
  let acceptanceQueue = Promise.resolve();
  let stopping = false;
  const background = new Set<Promise<void>>();

  function snapshot(): ExchangeSnapshot {
    const stored = Array.from(jobs.values(), ({ expiryTimer, auctionTimer, handoffTimer, refundPromise, verification, ...job }) => job);
    return { jobs: stored, nonce: nextNonce, trackRecords, ...(providerApprovals.size ? { providerApprovals } : {}) };
  }

  function checkpoint() {
    live?.save(snapshot());
  }

  function approval(solver: Address) {
    return providerApprovals.get(solver) ?? live?.allowlist[solver];
  }

  function setApproval(solver: Address, granted: Capability[], expected: Capability[]) {
    if (!live) return "unavailable";
    const current = new Set(approval(solver));
    const approved = [...new Set(granted)];
    const matches = (items: Capability[]) => items.length === current.size && items.every((capability) => current.has(capability));
    if (matches(approved)) return "saved";
    if (!matches([...new Set(expected)])) return "conflict";
    const previous = providerApprovals.get(solver);
    providerApprovals.set(solver, approved);
    try {
      checkpoint();
    } catch (error) {
      if (previous) providerApprovals.set(solver, previous);
      else providerApprovals.delete(solver);
      throw error;
    }
    const profiles = registry.get(solver);
    if (profiles) {
      for (const capability of profiles.keys()) if (!approved.includes(capability)) profiles.delete(capability);
      if (!profiles.size) registry.delete(solver);
    }
    return "saved";
  }

  function serializeOpen<T>(operation: () => Promise<T>) {
    const accepted = acceptanceQueue.then(operation);
    acceptanceQueue = accepted.then(() => {}, () => {});
    return accepted;
  }

  function available(solver: Address, capability: Capability, now = seconds()) {
    const profile = registry.get(solver)?.get(capability);
    return profile && profile.validUntil > now ? profile : undefined;
  }

  function hasProvider(capability: Capability) {
    return Array.from(registry.keys()).some((solver) => available(solver, capability));
  }

  async function register(lease: SolverLease) {
    const { solver, name, capability, validUntil, signature } = lease;
    const now = seconds();
    if (validUntil <= now || validUntil > now + 60) return false;
    if (live && !approval(solver)?.includes(capability)) return false;
    const valid = await verifyTypedData({
      address: solver, domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
      message: { solver, name, capability, validUntil: BigInt(validUntil) }, signature,
    }).catch(() => false);
    if (!valid) return false;

    if ("fundSolver" in chain) {
      let fund = funding.get(solver);
      if (!fund) {
        if (funding.size >= 128) return false;
        fund = chain.fundSolver(solver).catch((error: unknown) => { funding.delete(solver); throw error; });
        funding.set(solver, fund);
      }
      await fund;
    }
    const cutoff = leaseCutoffs.get(solver) ?? 0;
    const registeredAt = seconds();
    if (validUntil <= registeredAt || validUntil <= cutoff || (live && !approval(solver)?.includes(capability))) return false;
    if (cutoff <= registeredAt) leaseCutoffs.delete(solver);
    const profiles = registry.get(solver) ?? new Map<Capability, Profile>();
    if (validUntil > (profiles.get(capability)?.validUntil ?? 0)) profiles.set(capability, { name, capability, validUntil });
    registry.set(solver, profiles);
    return true;
  }

  async function feed(solver: Address, validUntil: number, signature: Hex) {
    const now = seconds();
    if (validUntil <= now || validUntil > now + 60) return;
    if (live ? !approval(solver)?.length : !capabilities.some((capability) => available(solver, capability))) return;
    const valid = await verifyTypedData({
      address: solver, domain: chain.domain, types: feedTypes, primaryType: "SolverFeed",
      message: { solver, validUntil: BigInt(validUntil) }, signature,
    }).catch(() => false);
    const approved = approval(solver);
    if (!valid || validUntil <= seconds() || (live && !approved?.length)) return;
    return Array.from(jobs.values()).flatMap((job) => {
      const isOpen = job.status === "matching" && job.acceptingBids && available(solver, job.work.capability);
      const isWinner = !job.paymentRequiredAt && job.winner?.solver === solver && (job.status === "awarded" || job.status === "interrupted") &&
        (!live || approved?.includes(job.work.capability));
      if (job.deadline <= seconds() || !(isOpen || isWinner)) return [];
      const privateInputs = live || job.handoff || job.parent;
      return [{
        id: job.id, state: isOpen ? "open" : "awarded", capability: job.work.capability,
        work: privateInputs && isOpen ? undefined : job.work, specHash: job.specHash, buyerReview: requiredReview(job.work),
        funding: job.funding, award: job.award, startBlock: job.startBlock.toString(), endBlock: job.searchEnd?.toString(),
        deadline: job.deadline, maxFee: job.budget.toString(),
      }];
    });
  }

  async function bid(id: Hex, offer: SolverOffer) {
    const job = jobs.get(id);
    const now = seconds();
    if (!job?.acceptingBids || !available(offer.solver, job.work.capability) || offer.fee > job.budget || offer.fee % baseUnitsPerCent !== 0n
      || offer.validUntil <= now || offer.validUntil > job.deadline || now + offer.etaSeconds >= job.deadline) return false;
    const message = {
      intentId: id, solver: offer.solver, fee: offer.fee, etaSeconds: offer.etaSeconds, validUntil: BigInt(offer.validUntil),
    };
    const valid = await verifyTypedData({
      address: offer.solver, domain: chain.domain, types: bidTypes, primaryType: "Bid", message, signature: offer.signature,
    }).catch(() => false);
    const profile = available(offer.solver, job.work.capability);
    if (!valid || !job.acceptingBids || !profile) return false;
    const previous = job.bids.get(offer.solver);
    if (previous) return previous.signature === offer.signature;
    job.bids.set(offer.solver, { name: profile.name, ...message, signature: offer.signature });
    try {
      checkpoint();
    } catch (error) {
      job.bids.delete(offer.solver);
      throw error;
    }
    return true;
  }

  function update(job: Job, status: JobStatus) {
    job.status = status;
    job.activities.push({ kind: status, time: Date.now() });
    try { checkpoint(); } catch { console.error("Could not save workspace state for", job.id); }
    if (status === "paid") scheduleHandoff(job);
  }

  function canStartDraft(deadline: number) {
    return Date.now() + bidWindowMs + 5000 < deadline * 1000;
  }

  function verifiedFields(job: Job | undefined) {
    const evidence = job?.evidence;
    if (job?.work.capability === extractCapability && job.status === "paid" && job.policyEvaluated === true &&
      job.settlement && evidence && "artifact" in evidence && evidence.artifact.kind === "fields") return evidence.artifact;
  }

  function canDraft(job: Job | undefined) {
    if (!job || !verifiedFields(job)) return false;
    const draft = handoffJobs.get(job.id);
    if (draft) return ["funding_failed", "refunded", "no_match"].includes(draft.status);
    return !job.handoff || !canStartDraft(job.handoff.deadline);
  }

  function scheduleHandoff(job: Job, delay = 0) {
    const { handoff, evidence } = job;
    if (stopping || job.handoffTimer || job.status !== "paid" || !job.policyEvaluated || !handoff || handoffJobs.has(job.id) ||
      !canStartDraft(handoff.deadline) || !evidence || !("artifact" in evidence) || evidence.artifact.kind !== "fields") return;
    const work = draftingWork(handoff.brief, evidence.artifact);
    job.handoffTimer = setTimeout(() => {
      job.handoffTimer = undefined;
      const draft = create(work, handoff.maxFee, 0, job.selection, "handoff:" + job.id, { parent: job.id, deadline: handoff.deadline })
        .catch((error: unknown) => {
          if (!(error instanceof NoAvailableSolver)) console.error("Could not open draft for", job.id);
          scheduleHandoff(job, 2500);
        });
      runInBackground(job, draft);
    }, delay).unref();
  }

  function recordClosure(job: Job, receipt: TransactionReceipt) {
    const logs = receipt.logs.filter((log) => isAddressEqual(log.address, chain.escrow));
    const closed = parseEventLogs({ abi: escrowAbi, eventName: "JobClosed", logs }).find((log) => log.args.id === job.id);
    if (!closed) throw new Error("Missing escrow closure event");
    clearTimeout(job.expiryTimer);
    job.settlement = {
      paid: dollars(closed.args.paid), refunded: dollars(closed.args.refunded),
      transaction: receipt.transactionHash, gasUsed: receipt.gasUsed.toString(),
    };
    const evaluation = parseEventLogs({ abi: escrowAbi, eventName: "PolicyEvaluated", logs }).find((log) => log.args.id === job.id);
    if (evaluation) job.policyEvaluated = evaluation.args.accepted;
    if (job.winner) {
      const solver = job.winner.solver;
      const records = trackRecords.get(job.work.capability);
      const record = records?.get(solver) ?? { verified: 0, resolved: 0 };
      const verified = Boolean(evaluation && (job.work.capability === invoiceCapability || evaluation.args.accepted));
      records?.set(solver, { verified: record.verified + Number(verified), resolved: record.resolved + 1 });
    }
    return closed.args.paid > 0n;
  }

  async function closeJob(job: Job, action: "settle" | "refund", signer: LocalAccount, args: readonly unknown[]) {
    if (job.funding === "0x") return false;
    checkpoint();
    const receipt = await chain.write(signer, chain.escrow, escrowAbi, action, args);
    return recordClosure(job, receipt);
  }

  async function verifyPayment(job: Job, result: Extract<SolverResult, { transaction: Hex }>) {
    if (job.work.capability !== invoiceCapability || job.searchEnd === undefined) return;
    const receipt = await receipts.getTransactionReceipt({ hash: result.transaction }).catch(() => undefined);
    if (receipt?.status !== "success" || receipt.blockNumber < job.startBlock || receipt.blockNumber > job.searchEnd) return;
    const log = receipt.logs.find((entry) => entry.logIndex === result.logIndex);
    if (!log || !isAddressEqual(log.address, chain.token)) return;
    const transfer = parseEventLogs({ abi: [transferEvent], eventName: "Transfer", logs: [log] })[0];
    if (!transfer) return;
    const value = transfer.args.value;
    if (!isAddressEqual(transfer.args.to, job.work.recipient) || value % baseUnitsPerCent !== 0n || value / baseUnitsPerCent > 0xffffffffn) return;
    return { value: Number(value / baseUnitsPerCent), details: { ...result, actual: dollars(value) } };
  }

  async function verifyResult(job: Job, result: SolverResult, resultId: Hex, solver: Address) {
    const getReceipt = (hash: Hex) => receipts.getTransactionReceipt({ hash }).catch(() => undefined);
    const [submission, fundingReceipt] = await Promise.all([getReceipt(result.submission), getReceipt(job.funding)]);
    if (submission?.status !== "success" || !isAddressEqual(submission.from, solver)
      || !matchesOpenedReceipt(fundingReceipt, chain.escrow, job.id, workCommitment(job.work), requiredReview(job.work))) return false;
    const event = parseEventLogs({ abi: escrowAbi, eventName: "ResultSubmitted", logs: submission.logs })
      .find((log) => isAddressEqual(log.address, chain.escrow) && log.args.id === job.id && log.args.resultId === resultId);
    if (!event) return false;

    if (job.reviewKey) {
      if (!("artifact" in result) || result.artifact.kind !== "report") return false;
      job.evidence = { ...result, resultId, checks: [] };
      update(job, "awaiting_review");
      return true;
    }

    let actualValue: number;
    if ("artifact" in result) {
      const evaluation = checkArtifact(job.work, result.artifact);
      if (!evaluation) return false;
      actualValue = evaluation.value;
      job.evidence = { ...result, resultId, checks: evaluation.checks };
    } else {
      const evaluation = await verifyPayment(job, result);
      if (!evaluation) return false;
      actualValue = evaluation.value;
      job.evidence = { ...evaluation.details, resultId };
    }
    update(job, "verifying");
    if (!live) await wait(300);
    await settle(job, resultId, actualValue, chain.verifier);
    return true;
  }

  async function settle(job: Job, resultId: Hex, actualValue: number, reviewer: LocalAccount) {
    const signature = await reviewer.signTypedData({
      domain: chain.domain, types: evidenceTypes, primaryType: "Evidence", message: { intentId: job.id, resultId, actualValue },
    });
    const paid = await closeJob(job, "settle", reviewer, [job.id, actualValue, signature]);
    update(job, paid ? "paid" : "refunded");
  }

  function canReview(job: Job | undefined, receiptKey: string): job is Job {
    return Boolean(job?.reviewKey && (live || (/^[\da-f]{64}$/.test(receiptKey) &&
      timingSafeEqual(job.reviewKey, Buffer.from(receiptKey, "hex")))));
  }

  function reviewContext(id: Hex, receiptKey: string) {
    const job = jobs.get(id);
    if (!canReview(job, receiptKey) || !("source" in job.work)) return;
    return { source: job.work.source, checklist: job.work.checklist };
  }

  async function review(id: Hex, decision: boolean, receiptKey: string) {
    const job = jobs.get(id);
    if (!canReview(job, receiptKey)) return "unauthorized";
    if (job.status !== "awaiting_review" || job.verification || job.refundPromise || !job.evidence ||
      job.deadline <= seconds()) return "conflict";
    if (live) {
      if (job.reviewDecision !== undefined && job.reviewDecision !== decision) return "conflict";
      const previous = job.reviewDecision;
      job.reviewDecision = decision;
      try { checkpoint(); } catch (error) { job.reviewDecision = previous; throw error; }
    }
    const resultId = job.evidence.resultId;
    job.verification = settle(job, resultId, Number(decision), chain.buyer).then(() => true).catch((error: unknown) => {
      if (live) handleFailure(job, error);
      throw error;
    });
    try {
      await job.verification;
      return "recorded";
    } finally {
      job.verification = undefined;
    }
  }

  async function result(id: Hex, submission: SolverResult, proof?: Hex) {
    const job = jobs.get(id);
    if (!job?.winner) return false;
    const resultId = "artifact" in submission ? identifyArtifact(id, submission.artifact) :
      identifyPayment(submission.transaction, submission.logIndex);
    if (proof && !await verifyTypedData({ address: job.winner.solver, domain: chain.domain, types: resultProofTypes,
      primaryType: "SolverResult", message: { intentId: id, submission: submission.submission, resultId }, signature: proof,
    }).catch(() => false)) return false;
    const matches = () => job.evidence?.submission === submission.submission && job.evidence.resultId === resultId;
    if (job.settlement || job.status === "awaiting_review") return matches();
    if (job.deadline <= seconds()) return false;
    if (job.verification) {
      await job.verification;
      return Boolean((job.settlement || job.evidence && job.reviewKey) && matches());
    }
    if (job.status !== "awarded" && job.status !== "interrupted") return false;
    job.verification = verifyResult(job, submission, resultId, job.winner.solver).catch((error: unknown) => {
      handleFailure(job, error);
      throw error;
    }).finally(() => { job.verification = undefined; });
    return job.verification;
  }

  async function paymentRequired(id: Hex, validUntil: number, signature: Hex) {
    const job = jobs.get(id);
    const solver = job?.winner?.solver;
    const now = seconds();
    if (!job?.award || !solver || validUntil <= now || validUntil > now + 60 ||
      (live && !approval(solver)?.includes(job.work.capability))) return false;
    const signed = await verifyTypedData({ address: solver, domain: chain.domain, types: paymentRequiredTypes,
      primaryType: "PaymentRequired", message: { intentId: id, validUntil: BigInt(validUntil) }, signature,
    }).catch(() => false);
    if (!signed || validUntil <= seconds() || (live && !approval(solver)?.includes(job.work.capability))) return false;
    if (job.paymentRequiredAt) return true;
    if (job.settlement || job.verification || job.evidence || job.refundPromise || job.deadline <= seconds() ||
      (job.status !== "awarded" && job.status !== "interrupted")) return false;
    const previous = job.status;
    job.paymentRequiredAt = seconds();
    job.status = "interrupted";
    job.activities.push({ kind: "interrupted", time: Date.now() });
    try { checkpoint(); } catch (error) {
      job.status = previous;
      job.paymentRequiredAt = undefined;
      job.activities.pop();
      throw error;
    }
    registry.delete(solver);
    leaseCutoffs.set(solver, job.paymentRequiredAt + 60);
    return true;
  }

  function handleFailure(job: Job, error: unknown) {
    job.acceptingBids = false;
    if (!job.settlement) {
      update(job, "interrupted");
      if (liveChain) scheduleRecovery(job);
    }
    console.error("Job interrupted", job.id, error instanceof Error ? error.message : "Unknown error");
  }

  function runInBackground(job: Job, operation: Promise<unknown>) {
    const task = operation.then(() => {}, (error: unknown) => handleFailure(job, error))
      .finally(() => { background.delete(task); });
    background.add(task);
  }

  function scheduleExpiry(job: Job) {
    if (stopping || job.settlement || job.funding === "0x") return;
    clearTimeout(job.expiryTimer);
    job.expiryTimer = setTimeout(() => runInBackground(job, refund(job.id)),
      Math.max(0, job.deadline * 1000 - Date.now() + 1100)).unref();
  }

  function scheduleAward(job: Job) {
    if (stopping) return;
    const now = Date.now();
    job.auctionClosesAt = Math.max(job.auctionClosesAt ?? now + bidWindowMs, now);
    job.acceptingBids = true;
    job.auctionTimer = setTimeout(() => runInBackground(job, award(job)), job.auctionClosesAt - now).unref();
  }

  async function prepareAuction(job: Job) {
    const { work } = job;
    if (work.capability === invoiceCapability && job.searchEnd === undefined) {
      if (!("payer" in chain)) throw new Error("Sample payments are only available in integration tests.");
      const actual = work.scenario === "matched" ? 125000000n : 117500000n;
      const fixture = await chain.write(chain.payer, chain.token, chain.tokenAbi, "transfer", [work.recipient, actual]);
      job.searchEnd = fixture.blockNumber;
    }
    scheduleAward(job);
  }

  async function award(job: Job) {
    job.acceptingBids = false;
    if (job.settlement || job.refundPromise) return;
    const now = seconds();
    const exclusions: ExcludedBid[] = [];
    job.excludedBids = exclusions;
    const exclusionReason = ({ solver, validUntil, etaSeconds }: Offer, at: number): ExcludedBid["reason"] | undefined =>
      !available(solver, job.work.capability, at) ? "provider_unavailable" :
        validUntil <= at ? "offer_expired" : at + etaSeconds >= job.deadline ? "too_late" : undefined;
    const candidates = Array.from(job.bids.values()).filter((offer) => {
      const reason = exclusionReason(offer, now);
      if (!reason) return true;
      exclusions.push({ solver: offer.solver, name: offer.name, reason });
      return false;
    });
    job.ranking = rankOffers(candidates, job.selection, job.budget, job.deadline - now,
      trackRecords.get(job.work.capability) ?? new Map());
    checkpoint();
    while (job.ranking.length && !job.refundPromise && !job.settlement) {
      const winner = job.ranking[0];
      let reason = exclusionReason(winner, seconds());
      if (!reason) {
        try {
          const args = [winner, winner.signature];
          const receipt = liveChain ? await liveChain.write(chain.coordinator, chain.escrow, escrowAbi, "award", args, () => {
            if (job.refundPromise || job.settlement) throw new AwardSkipped();
            const reason = exclusionReason(winner, seconds());
            if (reason) throw new AwardSkipped(reason);
          }) : await chain.write(chain.coordinator, chain.escrow, escrowAbi, "award", args);
          job.winner = winner;
          job.award = receipt.transactionHash;
          update(job, "awarded");
          return;
        } catch (error) {
          if (error instanceof AwardSkipped) {
            if (!error.reason) return;
            reason = error.reason;
          } else {
            const rejected = error instanceof RevertedTransaction ||
              (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError)
                instanceof ContractFunctionRevertedError);
            if (!rejected) throw error;
            reason = exclusionReason(winner, seconds());
            if (!reason) throw error;
          }
        }
      }
      exclusions.push({ solver: winner.solver, name: winner.name, reason });
      job.ranking.shift();
      checkpoint();
    }
    if (!job.refundPromise && !job.settlement) {
      await closeJob(job, "refund", chain.buyer, [job.id]);
      update(job, "no_match");
    }
  }

  function scheduleRecovery(job: Job) {
    if (stopping) return;
    clearTimeout(job.auctionTimer);
    job.auctionTimer = setTimeout(() => {
      const recovery = reconcileLiveJob(job).catch(() => {
        scheduleRecovery(job);
      });
      runInBackground(job, recovery);
    }, 4000).unref();
  }

  async function fundJob(job: Job, authorization: FundingTerms, needsApproval = true) {
    if (needsApproval) await chain.write(chain.buyer, chain.token, chain.tokenAbi, "approve", [chain.escrow, job.budget]);
    const receipt = await chain.write(chain.coordinator, chain.escrow, escrowAbi, "open", authorization);
    job.funding = receipt.transactionHash;
    job.startBlock = receipt.blockNumber;
    job.pendingOpen = undefined;
    jobs.set(job.id, job);
    if (job.parent) handoffJobs.set(job.parent, job);
    update(job, "matching");
    scheduleExpiry(job);
    runInBackground(job, prepareAuction(job));
  }

  async function reconcileLiveJob(job: Job) {
    if (!liveChain || job.settlement || job.status === "funding_failed" || job.verification || job.refundPromise) return;
    const { events: [opened, awarded, closed], finalizedTime } = await liveChain.jobEvents(job.id, job.startBlock);
    if (!opened?.transactionHash || opened.blockNumber === null) {
      if (job.funding !== "0x") throw new Error("Missing opening transaction for " + job.id);
      if (finalizedTime >= job.deadline) {
        job.pendingOpen = undefined;
        update(job, "funding_failed");
        return;
      }
      if (job.pendingOpen && hasProvider(job.work.capability)) {
        await serializeOpen(async () => {
          const authorization = job.pendingOpen;
          if (stopping || !authorization || !canStartDraft(job.deadline) || !hasProvider(job.work.capability) ||
            (job.handoff && !hasProvider(draftingCapability))) return;
          const [intent] = authorization;
          // Reuse the original nonce so a recovered funding request can lock the fee only once.
          const token = { address: chain.token, abi: chain.tokenAbi } as const;
          const [used, balance, allowance] = await Promise.all([
            liveChain.publicClient.readContract({ address: chain.escrow, abi: escrowAbi,
              functionName: "usedNonces", args: [intent.principal, intent.nonce] }),
            liveChain.publicClient.readContract({ ...token, functionName: "balanceOf", args: [intent.principal] }),
            liveChain.publicClient.readContract({ ...token, functionName: "allowance", args: [intent.principal, chain.escrow] }),
          ]);
          if (!used && balance >= job.budget) await fundJob(job, authorization, allowance < job.budget);
        });
      }
      if (job.funding === "0x") scheduleRecovery(job);
      return;
    }
    job.funding = opened.transactionHash;
    job.pendingOpen = undefined;
    job.startBlock = opened.blockNumber;
    if (awarded?.transactionHash && !job.winner) {
      const winner = parseEventLogs({ abi: escrowAbi, eventName: "SolverAwarded", logs: [awarded] })[0];
      job.winner = job.ranking?.find((offer) => winner && isAddressEqual(offer.solver, winner.args.solver) &&
        offer.fee === winner.args.fee);
      if (!job.winner) throw new Error("Missing signed winning offer for " + job.id);
      job.award = awarded.transactionHash;
    }
    if (closed?.transactionHash) {
      const receipt = await receipts.getTransactionReceipt({ hash: closed.transactionHash });
      const paid = recordClosure(job, receipt);
      update(job, paid ? "paid" : job.winner ? "refunded" : "no_match");
      return;
    }
    if (job.winner) {
      if (job.reviewKey && job.evidence) {
        update(job, "awaiting_review");
        if (job.reviewDecision !== undefined && job.deadline > seconds()) await review(job.id, job.reviewDecision, "");
      } else {
        update(job, job.paymentRequiredAt ? "interrupted" : "awarded");
      }
    } else {
      update(job, "matching");
      if (job.deadline > seconds()) {
        job.auctionClosesAt = Date.now() + bidWindowMs;
        scheduleAward(job);
      }
    }
    scheduleExpiry(job);
  }

  async function create(request: WorkRequest, maxFee: string, minutes: number, selection: Selection, requestId?: string, step?: Step) {
    return serializeOpen(async () => {
      const terms = [request, maxFee, minutes, selection, ...(step ? [step] : [])];
      const requestHash = requestId ? keccak256(stringToHex(JSON.stringify(terms))) : undefined;
      const existing = requestId ? Array.from(jobs.values()).find((job) => job.requestId === requestId) : undefined;
      if (existing) {
        if (existing.requestHash !== requestHash) throw new DuplicateRequest();
        return { id: existing.id, reviewKey: !live ? (existing.handoff?.reviewKey ?? existing.reviewKey)?.toString("hex") : undefined };
      }
      if (!live && jobs.size >= 100) throw new Error("Integration test session is full.");
      if ((live || step) && (request.capability === invoiceCapability || !hasProvider(request.capability))) throw new NoAvailableSolver();
      const followup = step && "handoff" in step ? step.handoff : undefined;
      const upstream = step && "parent" in step ? step : undefined;
      if (followup && !hasProvider(draftingCapability)) throw new NoAvailableSolver();
      if (upstream?.deadline !== undefined && !canStartDraft(upstream.deadline)) throw new NoAvailableSolver();
      if (upstream && upstream.deadline === undefined && !canDraft(jobs.get(upstream.parent))) {
        throw new DraftUnavailable("This extraction already has a draft or an approved handoff in progress.");
      }
      const nonce = ++nextNonce;
      const work: Work = request.capability === invoiceCapability ?
        { ...request, recipient: getAddress("0x" + keccak256(stringToHex("invoice-recipient:" + nonce)).slice(-40)) } : request;
      const specHash = workCommitment(work);
      const buyerReview = requiredReview(work);
      const totalDeadline = upstream?.deadline ?? seconds() + minutes * 60;
      const deadline = followup ? totalDeadline - minutes * 30 : totalDeadline;
      const cents = BigInt(maxFee.replace(".", ""));
      const budget = (followup ? cents / 2n : cents) * baseUnitsPerCent;
      const handoff = followup ? { brief: followup, maxFee: dollars(cents * baseUnitsPerCent - budget), deadline: totalDeadline,
        reviewKey: !live ? randomBytes(32) : undefined } : undefined;
      const intent = {
        principal: chain.buyer.address, specHash,
        expectedValue: targetValue(work), maxFee: budget, deadline: BigInt(deadline),
        selectionMode: selectionModes.indexOf(selection), buyerReview, nonce, policyHash: chain.policyHash,
      };
      const typed = { domain: chain.domain, types: intentTypes, primaryType: "Intent", message: intent } as const;
      const id = hashTypedData(typed);
      const signature = await chain.buyer.signTypedData(typed);
      const authorization = [intent, signature] as const;
      const openedAt = Date.now();
      const handoffReviewKey = upstream?.deadline !== undefined ? jobs.get(upstream.parent)?.handoff?.reviewKey : undefined;
      const job: Job = {
        id, work, specHash, handoff, parent: upstream?.parent,
        reviewKey: buyerReview ? handoffReviewKey ?? randomBytes(32) : undefined,
        status: "funding", selection, openedAt, deadline, startBlock: await liveChain?.publicClient.getBlockNumber() ?? 0n,
        budget, funding: "0x", acceptingBids: false, requestId, requestHash,
        pendingOpen: live && step ? authorization : undefined,
        activities: [{ kind: "funding", time: openedAt }], bids: new Map(),
      };
      if (live) {
        jobs.set(id, job);
        try { checkpoint(); } catch (error) { jobs.delete(id); throw error; }
        if (job.parent) handoffJobs.set(job.parent, job);
      }
      try {
        await fundJob(job, authorization);
      } catch (error) {
        if (!live) throw error;
        if (error instanceof RevertedTransaction) {
          job.pendingOpen = undefined;
          update(job, "funding_failed");
        } else scheduleRecovery(job);
        return { id };
      }
      return { id, reviewKey: !live ? (job.handoff?.reviewKey ?? job.reviewKey)?.toString("hex") : undefined };
    });
  }

  function createDraft(parent: Hex, brief: CommunicationHandoff, maxFee: string, minutes: number, selection: Selection, requestId: string) {
    const fields = verifiedFields(jobs.get(parent));
    if (!fields) throw new DraftUnavailable("Drafting needs a completed extraction with verified fields.");
    return create(draftingWork(brief, fields), maxFee, minutes, selection, requestId, { parent });
  }

  function get(id: Hex) {
    const job = jobs.get(id);
    if (!job) return;
    const draft = handoffJobs.get(id);
    const selectionPending = job.status === "matching" && Boolean(job.ranking) && !job.acceptingBids;
    const showRanking = job.status !== "matching" || selectionPending;
    const handoff = draft ? {
      maxFee: dollars(draft.budget), deadline: draft.deadline, id: draft.id, provider: draft.winner?.name, status: draft.status,
    } : job.handoff && {
      maxFee: job.handoff.maxFee, deadline: job.handoff.deadline, id: undefined, provider: undefined,
      status: ["refunded", "no_match", "funding_failed"].includes(job.status) ? "skipped" :
        job.status === "paid" && !canStartDraft(job.handoff.deadline) ? "expired" : "waiting",
    };
    return {
      id, status: job.status, capability: job.work.capability, specHash: job.specHash, handoff, parent: job.parent, canDraft: canDraft(job),
      selection: job.selection, weights: weights[job.selection],
      invoice: job.work.capability === invoiceCapability ? invoice : undefined, maxFee: dollars(job.budget), deadline: job.deadline,
      activities: job.activities, openedAt: job.openedAt, responses: job.bids.size,
      selectionPending, bids: showRanking ? (job.ranking ?? []).map(showBid) : [],
      excludedBids: showRanking ? job.excludedBids ?? [] : [],
      winner: job.winner && showBid(job.winner), award: job.award, funding: job.funding,
      policyEvaluated: job.policyEvaluated, evidence: job.evidence, settlement: job.settlement,
      paymentRequired: Boolean(job.paymentRequiredAt),
      buyerReview: Boolean(job.reviewKey), checklist: "source" in job.work ? job.work.checklist : undefined,
    };
  }

  async function refund(id: Hex) {
    const job = jobs.get(id);
    if (!job || job.funding === "0x") return false;
    if (job.refundPromise) return job.refundPromise;
    if (job.settlement || seconds() < job.deadline) return false;
    job.acceptingBids = false;
    job.refundPromise = Promise.resolve(job.verification).catch(() => false).then(async () => {
      if (job.settlement) return false;
      await closeJob(job, "refund", chain.buyer, [job.id]);
      update(job, "refunded");
      return true;
    }).catch((error: unknown) => {
      job.refundPromise = undefined;
      throw error;
    });
    return job.refundPromise;
  }

  return {
    create, createDraft, get, refund, review, reviewContext, register, feed, bid, result, paymentRequired, setApproval, snapshot,
    list() {
      return Array.from(jobs.values(), ({ id, work, status, openedAt, parent, handoff }) => ({
        id, capability: work.capability, status, openedAt, step: parent ? "draft" : handoff || handoffJobs.has(id) ? "extract" : undefined,
      }));
    },
    agents() {
      const now = seconds();
      const wallets = new Set([...Object.keys(live?.allowlist ?? {}).map((wallet) => getAddress(wallet)), ...providerApprovals.keys()]);
      return [...wallets].flatMap((solver) => {
        const approved = approval(solver);
        if (!approved?.length) return [];
        const profiles = registry.get(solver);
        let latest: Profile | undefined;
        const capabilities = Array.from(new Set(approved), (id) => {
          const profile = profiles?.get(id);
          if (profile && (!latest || profile.validUntil > latest.validUntil)) latest = profile;
          return { id, connected: Boolean(available(solver, id, now)) };
        });
        return [{ wallet: solver, name: latest?.name, connected: capabilities.some((capability) => capability.connected), capabilities }];
      }).sort((first, second) => Number(second.connected) - Number(first.connected));
    },
    get eligible() { return Array.from(registry.keys()).filter((solver) => capabilities.some((capability) => available(solver, capability))).length; },
    get availability() {
      return Object.fromEntries(capabilities.map((capability) => [
        capability, Array.from(registry.keys()).filter((solver) => available(solver, capability)).length,
      ]));
    },
    resume() {
      for (const job of restored?.jobs ?? []) {
        scheduleHandoff(job);
        if (job.settlement) continue;
        if (liveChain) {
          job.acceptingBids = false;
          runInBackground(job, reconcileLiveJob(job));
          continue;
        }
        scheduleExpiry(job);
        if (job.status === "matching" && job.deadline > seconds()) {
          job.auctionClosesAt = Math.max(job.auctionClosesAt ?? 0, Date.now() + bidWindowMs);
          runInBackground(job, prepareAuction(job));
        }
      }
    },
    async stop() {
      stopping = true;
      for (const job of jobs.values()) {
        clearTimeout(job.expiryTimer);
        clearTimeout(job.auctionTimer);
        clearTimeout(job.handoffTimer);
      }
      await acceptanceQueue;
      await Promise.all(background);
    },
  };
}
