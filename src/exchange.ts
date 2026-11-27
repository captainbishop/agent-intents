import { setTimeout as wait } from "node:timers/promises";
import { BaseError, ContractFunctionRevertedError, getAddress, hashTypedData, isAddressEqual, keccak256, parseEventLogs, stringToHex, verifyTypedData } from "viem";
import type { Address, Hex, LocalAccount } from "viem";
import { RevertedTransaction, escrowAbi, evidenceTypes, intentTypes } from "./chain.ts";
import type { startChain } from "./chain.ts";
import { bidTypes, identifyPayment, invoiceCapability, leaseTypes, seconds, transferEvent } from "./solver-protocol.ts";
import type { SolverLease, SolverOffer, SolverResult } from "./solver-protocol.ts";
import { rankOffers, selectionModes, weights } from "./selection.ts";
import type { Selection, TrackRecord } from "./selection.ts";

export const invoice = { reference: "INV-2048", vendor: "Northstar Studio", expected: "125.00", expectedCents: 12500 };
const baseUnitsPerCent = 10000n;
const dollars = (amount: bigint) => (amount / 1000000n).toString() + "." + (amount % 1000000n / baseUnitsPerCent).toString().padStart(2, "0");

type Chain = Awaited<ReturnType<typeof startChain>>;
type JobStatus = "matching" | "awarded" | "verifying" | "paid" | "refunded" | "no_match" | "interrupted";
type Scenario = "matched" | "short";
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
type Settlement = { paid: string; refunded: string; transaction: Hex; gasUsed: string };
type Job = {
  id: Hex;
  recipient: Address;
  status: JobStatus;
  scenario: Scenario;
  selection: Selection;
  openedAt: number;
  deadline: number;
  startBlock: bigint;
  searchEnd?: bigint;
  budget: bigint;
  funding: Hex;
  activities: Activity[];
  bids: Map<Address, Offer>;
  acceptingBids: boolean;
  refundPromise?: Promise<boolean>;
  expiryTimer?: NodeJS.Timeout;
  verification?: Promise<boolean>;
  ranking?: RankedOffer[];
  winner?: RankedOffer;
  award?: Hex;
  evidence?: SolverResult & { actual: string };
  policyEvaluated?: boolean;
  settlement?: Settlement;
};
type Profile = Pick<SolverLease, "name" | "capability" | "validUntil">;

const showBid = (bid: RankedOffer) => ({
  name: bid.name, fee: dollars(bid.fee), etaSeconds: bid.etaSeconds, solver: bid.solver,
  score: bid.score / 100, history: bid.history,
});

export function createExchange(chain: Chain, bidWindowMs: number) {
  const jobs = new Map<Hex, Job>();
  const registry = new Map<Address, Profile>();
  const funding = new Map<Address, Promise<void>>();
  const trackRecords = new Map<Address, TrackRecord>();
  let nextNonce = 0n;
  let acceptanceQueue = Promise.resolve();

  const available = (solver: Address, now = seconds()) => {
    const profile = registry.get(solver);
    return profile?.capability === invoiceCapability && profile.validUntil > now ? profile : undefined;
  };

  async function register(lease: SolverLease) {
    const { solver, name, capability, validUntil, signature } = lease;
    const now = seconds();
    if (validUntil <= now || validUntil > now + 60) return false;
    const valid = await verifyTypedData({
      address: solver, domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
      message: { solver, name, capability, validUntil: BigInt(validUntil) }, signature,
    }).catch(() => false);
    if (!valid) return false;

    let fund = funding.get(solver);
    if (!fund) {
      if (funding.size >= 128) return false;
      fund = chain.fundSolver(solver).catch((error: unknown) => { funding.delete(solver); throw error; });
      funding.set(solver, fund);
    }
    await fund;
    if (validUntil <= seconds()) return false;
    if (validUntil > (registry.get(solver)?.validUntil ?? 0)) registry.set(solver, { name, capability, validUntil });
    return true;
  }

  function feed(solver: Address) {
    if (!available(solver)) return;
    return Array.from(jobs.values()).flatMap((job) => {
      const isOpen = job.status === "matching" && job.acceptingBids;
      const isWinner = job.winner?.solver === solver && (job.status === "awarded" || job.status === "interrupted");
      if (job.searchEnd === undefined || job.deadline <= seconds() || !(isOpen || isWinner)) return [];
      return [{
        id: job.id, state: isOpen ? "open" : "awarded", capability: invoiceCapability,
        recipient: job.recipient, startBlock: job.startBlock.toString(), endBlock: job.searchEnd.toString(),
        deadline: job.deadline, maxFee: job.budget.toString(),
      }];
    });
  }

  async function bid(id: Hex, offer: SolverOffer) {
    const job = jobs.get(id);
    const profile = available(offer.solver);
    const now = seconds();
    if (!job?.acceptingBids || !profile || offer.fee > job.budget || offer.fee % baseUnitsPerCent !== 0n
      || offer.validUntil <= now || offer.validUntil > job.deadline || now + offer.etaSeconds >= job.deadline) return false;
    const message = {
      intentId: id, solver: offer.solver, fee: offer.fee, etaSeconds: offer.etaSeconds, validUntil: BigInt(offer.validUntil),
    };
    const valid = await verifyTypedData({
      address: offer.solver, domain: chain.domain, types: bidTypes, primaryType: "Bid", message, signature: offer.signature,
    }).catch(() => false);
    if (!valid || !job.acceptingBids) return false;
    const previous = job.bids.get(offer.solver);
    if (previous) return previous.signature === offer.signature;
    job.bids.set(offer.solver, { name: profile.name, ...message, signature: offer.signature });
    return true;
  }

  function update(job: Job, status: JobStatus) {
    job.status = status;
    job.activities.push({ kind: status, time: Date.now() });
  }

  async function closeJob(job: Job, action: "settle" | "refund", signer: LocalAccount, args: readonly unknown[]) {
    const receipt = await chain.write(signer, chain.escrow, escrowAbi, action, args);
    const logs = receipt.logs.filter((log) => isAddressEqual(log.address, chain.escrow));
    const closed = parseEventLogs({ abi: escrowAbi, eventName: "JobClosed", logs })[0];
    if (!closed) throw new Error("Missing escrow closure event");
    clearTimeout(job.expiryTimer);
    job.settlement = {
      paid: dollars(closed.args.paid), refunded: dollars(closed.args.refunded),
      transaction: receipt.transactionHash, gasUsed: receipt.gasUsed.toString(),
    };
    const evaluation = parseEventLogs({ abi: escrowAbi, eventName: "PolicyEvaluated", logs })[0];
    if (evaluation) job.policyEvaluated = evaluation.args.accepted;
    if (job.winner) {
      const solver = job.winner.solver;
      const record = trackRecords.get(solver) ?? { verified: 0, resolved: 0 };
      trackRecords.set(solver, { verified: record.verified + (evaluation ? 1 : 0), resolved: record.resolved + 1 });
    }
    return closed.args.paid > 0n;
  }

  async function verifyResult(job: Job, result: SolverResult, solver: Address) {
    const paymentId = identifyPayment(result.transaction, result.logIndex);
    const [submission, receipt] = await Promise.all([
      chain.publicClient.getTransactionReceipt({ hash: result.submission }).catch(() => undefined),
      chain.publicClient.getTransactionReceipt({ hash: result.transaction }).catch(() => undefined),
    ]);
    if (submission?.status !== "success" || receipt?.status !== "success") return false;
    const event = parseEventLogs({ abi: escrowAbi, eventName: "ResultSubmitted", logs: submission.logs })
      .find((log) => isAddressEqual(log.address, chain.escrow) && log.args.id === job.id && log.args.paymentId === paymentId);
    if (!event || !isAddressEqual(submission.from, solver) || job.searchEnd === undefined
      || receipt.blockNumber < job.startBlock || receipt.blockNumber > job.searchEnd) return false;
    const log = receipt.logs.find((entry) => entry.logIndex === result.logIndex);
    if (!log || !isAddressEqual(log.address, chain.token)) return false;
    const transfer = parseEventLogs({ abi: [transferEvent], eventName: "Transfer", logs: [log] })[0];
    if (!transfer) return false;
    const value = transfer.args.value;
    if (!isAddressEqual(transfer.args.to, job.recipient) || value % baseUnitsPerCent !== 0n || value / baseUnitsPerCent > 0xffffffffn) return false;

    job.evidence = { ...result, actual: dollars(value) };
    update(job, "verifying");
    await wait(300);
    const actualCents = Number(value / baseUnitsPerCent);
    const signature = await chain.verifier.signTypedData({
      domain: chain.domain, types: evidenceTypes, primaryType: "Evidence", message: { intentId: job.id, paymentId, actualCents },
    });
    const paid = await closeJob(job, "settle", chain.verifier, [job.id, actualCents, signature]);
    update(job, paid ? "paid" : "refunded");
    return true;
  }

  async function result(id: Hex, submission: SolverResult) {
    const job = jobs.get(id);
    if (!job?.winner) return false;
    if (job.settlement) return job.evidence?.submission === submission.submission &&
      job.evidence.transaction === submission.transaction && job.evidence.logIndex === submission.logIndex;
    if (job.deadline <= seconds()) return false;
    if (job.verification) {
      await job.verification;
      return job.evidence?.submission === submission.submission &&
        job.evidence.transaction === submission.transaction && job.evidence.logIndex === submission.logIndex;
    }
    if (job.status !== "awarded" && job.status !== "interrupted") return false;
    job.verification = verifyResult(job, submission, job.winner.solver).catch((error: unknown) => {
      handleFailure(job, error);
      throw error;
    }).finally(() => { job.verification = undefined; });
    return job.verification;
  }

  function handleFailure(job: Job, error: unknown) {
    job.acceptingBids = false;
    if (!job.settlement) update(job, "interrupted");
    console.error("Demo job interrupted", job.id, error);
  }

  async function award(job: Job) {
    await wait(bidWindowMs);
    job.acceptingBids = false;
    if (job.settlement || job.refundPromise) return;
    const now = seconds();
    const eligible = (offer: Offer, at: number) =>
      available(offer.solver, at) && offer.validUntil > at && at + offer.etaSeconds < job.deadline;
    const candidates = Array.from(job.bids.values()).filter((offer) => eligible(offer, now));
    job.ranking = rankOffers(candidates, job.selection, job.budget, job.deadline - now, trackRecords);
    while (job.ranking.length && !job.refundPromise) {
      const winner = job.ranking[0];
      if (eligible(winner, seconds())) {
        try {
          const receipt = await chain.write(chain.coordinator, chain.escrow, escrowAbi, "award", [winner, winner.signature]);
          job.winner = winner;
          job.award = receipt.transactionHash;
          update(job, "awarded");
          return;
        } catch (error) {
          const rejected = error instanceof RevertedTransaction ||
            (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError)
              instanceof ContractFunctionRevertedError);
          if (!rejected || eligible(winner, seconds())) throw error;
        }
      }
      job.ranking.shift();
    }
    if (!job.refundPromise) {
      await closeJob(job, "refund", chain.buyer, [job.id]);
      update(job, "no_match");
    }
  }

  async function create(scenario: Scenario, maxFee: string, minutes: number, selection: Selection) {
    const accepted = acceptanceQueue.then(async () => {
      if (jobs.size >= 100) throw new Error("Demo session is full. Restart it to run more requests.");
      const nonce = ++nextNonce;
      const recipient = getAddress("0x" + keccak256(stringToHex("invoice-recipient:" + nonce)).slice(-40));
      const deadline = seconds() + minutes * 60;
      const budget = BigInt(maxFee.replace(".", "")) * baseUnitsPerCent;
      const intent = {
        principal: chain.buyer.address, recipient, invoiceId: keccak256(stringToHex(invoice.reference + ":" + nonce)),
        expectedCents: invoice.expectedCents, maxFee: budget, deadline: BigInt(deadline),
        selectionMode: selectionModes.indexOf(selection), nonce, policyHash: chain.policyHash,
      };
      const typed = { domain: chain.domain, types: intentTypes, primaryType: "Intent", message: intent } as const;
      const id = hashTypedData(typed);
      const signature = await chain.buyer.signTypedData(typed);
      await chain.write(chain.buyer, chain.token, chain.tokenAbi, "approve", [chain.escrow, budget]);
      const fundingReceipt = await chain.write(chain.coordinator, chain.escrow, escrowAbi, "open", [intent, signature]);
      const openedAt = Date.now();
      const job: Job = {
        id, recipient, status: "matching", scenario, selection, openedAt, deadline, startBlock: fundingReceipt.blockNumber,
        budget, funding: fundingReceipt.transactionHash, acceptingBids: false,
        activities: [{ kind: "matching", time: openedAt }], bids: new Map(),
      };
      jobs.set(id, job);
      job.expiryTimer = setTimeout(() => { void refund(id).catch((error: unknown) => handleFailure(job, error)); },
        Math.max(0, deadline * 1000 - Date.now() + 1100)).unref();
      void (async () => {
        const actual = scenario === "matched" ? 125000000n : 117500000n;
        const fixture = await chain.write(chain.payer, chain.token, chain.tokenAbi, "transfer", [recipient, actual]);
        job.searchEnd = fixture.blockNumber;
        job.acceptingBids = true;
        await award(job);
      })().catch((error: unknown) => handleFailure(job, error));
      return id;
    });
    acceptanceQueue = accepted.then(() => {}, () => {});
    return accepted;
  }

  function get(id: Hex) {
    const job = jobs.get(id);
    if (!job) return;
    return {
      id, status: job.status, scenario: job.scenario, selection: job.selection, weights: weights[job.selection],
      invoice, maxFee: dollars(job.budget), deadline: job.deadline,
      activities: job.activities, openedAt: job.openedAt, responses: job.bids.size,
      bids: job.status === "matching" ? [] : (job.ranking ?? []).map(showBid),
      winner: job.winner && showBid(job.winner), award: job.award, funding: job.funding, recipient: job.recipient,
      policyEvaluated: job.policyEvaluated, evidence: job.evidence, settlement: job.settlement,
    };
  }

  async function refund(id: Hex) {
    const job = jobs.get(id);
    if (!job) return false;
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
    create, get, refund, register, feed, bid, result,
    get eligible() { return Array.from(registry.keys()).filter((solver) => available(solver)).length; },
    stop() { for (const job of jobs.values()) clearTimeout(job.expiryTimer); },
  };
}
