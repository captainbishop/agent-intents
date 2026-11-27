import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { decodeEventLog, encodeAbiParameters, getAddress, hashTypedData, isAddressEqual, keccak256, parseEventLogs, stringToHex } from "viem";
import type { Address, Hex, LocalAccount } from "viem";
import { bidTypes, escrowAbi, evidenceTypes, intentTypes, startChain } from "./chain.ts";

export const invoice = { reference: "INV-2048", vendor: "Northstar Studio", expected: "125.00", expectedCents: 12500 };
const capability = "invoice.reconcile";
const baseUnitsPerCent = 10000n;
const currentTime = () => Math.floor(Date.now() / 1000);
const dollars = (amount: bigint) => (amount / 1000000n).toString() + "." + (amount % 1000000n / baseUnitsPerCent).toString().padStart(2, "0");
export const demoAgents = [
  { name: "Ledger Scout", specialty: "Indexes recipient transfers", fee: "2.40", eta: 10 },
  { name: "Receipt Atlas", specialty: "Checks transfer receipts", fee: "3.10", eta: 20 },
];

type Chain = Awaited<ReturnType<typeof startChain>>;
type JobStatus = "matching" | "awarded" | "verifying" | "paid" | "refunded" | "no_match" | "interrupted";
type Scenario = "matched" | "short";
type Activity = { kind: string; time: number };
type Offer = {
  name: string;
  specialty: string;
  intentId: Hex;
  solver: Address;
  fee: bigint;
  etaSeconds: number;
  validUntil: bigint;
  signature: Hex;
};
type Evidence = { transaction: Hex; logIndex: number };
type Settlement = { paid: string; refunded: string; transaction: Hex };
type Job = {
  id: Hex;
  recipient: Address;
  status: JobStatus;
  scenario: Scenario;
  openedAt: number;
  deadline: number;
  startBlock: bigint;
  budget: bigint;
  funding: Hex;
  activities: Activity[];
  bids: Offer[];
  acceptingBids: boolean;
  refundPromise?: Promise<boolean>;
  winner?: Offer;
  award?: Hex;
  evidence?: Evidence & { actual: string; transaction: Hex; submission: Hex };
  policyEvaluated?: boolean;
  settlement?: Settlement;
};

const showBid = (bid: Offer) => ({
  name: bid.name, specialty: bid.specialty, fee: dollars(bid.fee), etaSeconds: bid.etaSeconds, solver: bid.solver,
});

export function createExchange(chain: Chain, bidWindowMs: number) {
  const jobs = new Map<Hex, Job>();
  const feed = new EventEmitter();
  let nextNonce = 0n;
  const registry = new Map<Address, string>();
  let acceptanceQueue = Promise.resolve();

  function update(job: Job, status: JobStatus) {
    job.status = status;
    job.activities.push({ kind: status, time: Date.now() });
  }

  async function closeJob(job: Job, action: "settle" | "refund", signer: LocalAccount, args: readonly unknown[]) {
    const receipt = await chain.write(signer, chain.escrow, escrowAbi, action, args);
    const closed = parseEventLogs({ abi: escrowAbi, eventName: "JobClosed", logs: receipt.logs })[0];
    if (!closed) throw new Error("Missing escrow closure event");
    job.settlement = {
      paid: dollars(closed.args.paid), refunded: dollars(closed.args.refunded), transaction: receipt.transactionHash,
    };
    const evaluation = parseEventLogs({ abi: escrowAbi, eventName: "PolicyEvaluated", logs: receipt.logs })[0];
    if (evaluation) job.policyEvaluated = evaluation.args.accepted;
    return closed.args.paid > 0n;
  }

  async function deliver(job: Job, result: Evidence, solver: LocalAccount) {
    const paymentId = keccak256(encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }], [result.transaction, BigInt(result.logIndex)],
    ));
    const submitted = await chain.write(solver, chain.escrow, escrowAbi, "submit", [job.id, paymentId]);
    update(job, "verifying");

    const receipt = await chain.publicClient.getTransactionReceipt({ hash: result.transaction });
    const log = receipt.logs.find((entry) => entry.logIndex === result.logIndex);
    if (!log || receipt.status !== "success" || receipt.blockNumber < job.startBlock || !isAddressEqual(log.address, chain.token)) {
      throw new Error("Evidence is outside the authorized payment window or token");
    }
    const transfer = decodeEventLog({ abi: chain.tokenAbi, eventName: "Transfer", data: log.data, topics: log.topics });
    const value = transfer.args.value;
    if (!isAddressEqual(transfer.args.to, job.recipient) || value % baseUnitsPerCent !== 0n || value / baseUnitsPerCent > 0xffffffffn) {
      throw new Error("Evidence does not describe this invoice's eligible payment");
    }

    job.evidence = { ...result, actual: dollars(value), submission: submitted.transactionHash };
    await wait(300);
    const actualCents = Number(value / baseUnitsPerCent);
    const signature = await chain.verifier.signTypedData({
      domain: chain.domain, types: evidenceTypes, primaryType: "Evidence", message: { intentId: job.id, paymentId, actualCents },
    });
    const paid = await closeJob(job, "settle", chain.verifier, [job.id, actualCents, signature]);
    update(job, paid ? "paid" : "refunded");
  }

  function handleFailure(job: Job, error: unknown) {
    job.acceptingBids = false;
    console.error("Demo job interrupted", job.id, error);
    update(job, "interrupted");
  }

  for (const [index, profile] of demoAgents.entries()) {
    const agent = chain.solvers[index];
    registry.set(agent.address, capability);

    feed.on("intent", (job: Job) => {
      void (async () => {
        await wait(Math.round(bidWindowMs * (index + 1) / 4));
        const fee = BigInt(profile.fee.replace(".", "")) * baseUnitsPerCent;
        if (!job.acceptingBids || registry.get(agent.address) !== capability
          || job.budget < fee || currentTime() + profile.eta + 2 >= job.deadline) return;
        const message = { intentId: job.id, solver: agent.address, fee, etaSeconds: profile.eta, validUntil: BigInt(job.deadline) };
        const signature = await agent.signTypedData({ domain: chain.domain, types: bidTypes, primaryType: "Bid", message });
        if (job.acceptingBids) job.bids.push({ ...profile, ...message, signature });
      })().catch((error: unknown) => console.error("Solver could not quote", profile.name, error));
    });

    feed.on("award", (job: Job, searchEnd: bigint) => {
      if (!job.winner || !isAddressEqual(job.winner.solver, agent.address)) return;
      void (async () => {
        await wait(index === 0 ? 350 : 500);
        let found: Evidence | undefined;
        if (index === 0) {
          const logs = await chain.publicClient.getLogs({
            address: chain.token, event: chain.tokenAbi[3], args: { to: job.recipient }, fromBlock: job.startBlock,
          });
          const log = logs[0];
          if (log?.transactionHash && log.logIndex !== null) found = { transaction: log.transactionHash, logIndex: log.logIndex };
        } else {
          for (let height = job.startBlock; height <= searchEnd && !found; height++) {
            const block = await chain.publicClient.getBlock({ blockNumber: height });
            for (const transaction of block.transactions) {
              const receipt = await chain.publicClient.getTransactionReceipt({ hash: transaction });
              const transfer = parseEventLogs({ abi: chain.tokenAbi, eventName: "Transfer", logs: receipt.logs })
                .find((log) => isAddressEqual(log.address, chain.token) && isAddressEqual(log.args.to, job.recipient));
              if (transfer) {
                found = { transaction, logIndex: transfer.logIndex };
                break;
              }
            }
          }
        }
        if (!found) throw new Error("No eligible transfer found");
        await deliver(job, found, agent);
      })().catch((error: unknown) => handleFailure(job, error));
    });
  }

  async function award(job: Job, searchEnd: bigint) {
    await wait(bidWindowMs);
    job.acceptingBids = false;
    const winner = job.bids.slice().sort((a, b) => (
      a.fee === b.fee ? a.etaSeconds - b.etaSeconds : a.fee < b.fee ? -1 : 1
    )).find((bid) => currentTime() + bid.etaSeconds < job.deadline);
    if (!winner) {
      await closeJob(job, "refund", chain.buyer, [job.id]);
      update(job, "no_match");
      return;
    }
    const receipt = await chain.write(chain.coordinator, chain.escrow, escrowAbi, "award", [winner, winner.signature]);
    job.winner = winner;
    job.award = receipt.transactionHash;
    update(job, "awarded");
    feed.emit("award", job, searchEnd);
  }

  async function create(scenario: Scenario, maxFee: string, minutes: number) {
    // Keep the demo's buyer allowance and funding transactions coupled per job.
    const accepted = acceptanceQueue.then(async () => {
      if (jobs.size >= 100) throw new Error("Demo session is full. Restart it to run more requests.");
      const nonce = ++nextNonce;
      const recipient = getAddress("0x" + keccak256(stringToHex("invoice-recipient:" + nonce)).slice(-40));
      const deadline = currentTime() + minutes * 60;
      const budget = BigInt(maxFee.replace(".", "")) * baseUnitsPerCent;
      const intent = {
        principal: chain.buyer.address, recipient, invoiceId: keccak256(stringToHex(invoice.reference + ":" + nonce)),
        expectedCents: invoice.expectedCents, maxFee: budget, deadline: BigInt(deadline), nonce, policyHash: chain.policyHash,
      };
      const typed = { domain: chain.domain, types: intentTypes, primaryType: "Intent", message: intent } as const;
      const id = hashTypedData(typed);
      const signature = await chain.buyer.signTypedData(typed);
      await chain.write(chain.buyer, chain.token, chain.tokenAbi, "approve", [chain.escrow, budget]);
      const funding = await chain.write(chain.coordinator, chain.escrow, escrowAbi, "open", [intent, signature]);
      const openedAt = Date.now();
      const job: Job = {
        id, recipient, status: "matching", scenario, openedAt, deadline, startBlock: funding.blockNumber,
        budget, funding: funding.transactionHash, acceptingBids: true, activities: [{ kind: "matching", time: openedAt }], bids: [],
      };
      jobs.set(id, job);
      void (async () => {
        const actual = scenario === "matched" ? 125000000n : 117500000n;
        const fixture = await chain.write(chain.payer, chain.token, chain.tokenAbi, "transfer", [recipient, actual]);
        feed.emit("intent", job);
        await award(job, fixture.blockNumber);
      })().catch((error: unknown) => handleFailure(job, error));
      return id;
    });
    acceptanceQueue = accepted.then(() => {}, () => {});
    return accepted;
  }

  function get(id: Hex) {
    const job = jobs.get(id);
    if (!job) return;
    const isMatching = job.status === "matching";
    return {
      id, status: job.status, scenario: job.scenario, invoice, maxFee: dollars(job.budget), deadline: job.deadline,
      activities: job.activities, openedAt: job.openedAt, responses: job.bids.length,
      bids: isMatching ? [] : job.bids.map(showBid), winner: job.winner && showBid(job.winner), award: job.award,
      funding: job.funding, recipient: job.recipient, policyEvaluated: job.policyEvaluated,
      evidence: job.evidence, settlement: job.settlement,
    };
  }

  async function refund(id: Hex) {
    const job = jobs.get(id);
    if (!job) return false;
    if (job.refundPromise) return job.refundPromise;
    if (job.status !== "interrupted" || currentTime() < job.deadline) return false;
    job.refundPromise = closeJob(job, "refund", chain.buyer, [job.id]).then(() => {
      update(job, "refunded");
      return true;
    }).catch((error: unknown) => {
      job.refundPromise = undefined;
      throw error;
    });
    return job.refundPromise;
  }

  return { create, get, refund, eligible: registry.size };
}
