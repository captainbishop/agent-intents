import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startApplication } from "../src/server.ts";

let app: Awaited<ReturnType<typeof startApplication>>;
before(async () => { app = await startApplication({ port: 0, bidWindowMs: 850 }); });
after(async () => { await app?.close(); });

async function submit(scenario: string, maxFee = "5.00", selection?: string) {
  return submitJob({ scenario, maxFee, selection, minutes: 3 });
}

async function submitJob(terms: object) {
  const response = await fetch(app.url + "/api/intents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(terms),
  });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  for (let attempt = 0; attempt < 100; attempt++) {
    const status = await fetch(app.url + "/api/intents/" + id).then((r) => r.json());
    if (["paid", "refunded", "no_match", "interrupted"].includes(status.status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("The job still has no outcome.");
}

test("a buyer posts one job, three solvers bid, and the contract pays only the chosen solver", async () => {
  const result = await submit("matched");
  assert.equal(result.status, "paid");
  assert.equal(result.bids.length, 3);
  assert.equal(result.winner.name, "Ledger Scout");
  assert.equal(result.winner.fee, "2.40");
  assert.equal(result.settlement.paid, "2.40");
  assert.equal(result.settlement.refunded, "2.60");
  assert.match(result.settlement.transaction, /^0x[\da-f]{64}$/i);
});

test("document extraction buys a verified JSON result from only solvers that advertised it", async () => {
  const job = await submitJob({
    work: { capability: "data.extract.json", document: "Project: Beacon\nRelease: 5.1\nOwner: Operations" },
    maxFee: "5.00", minutes: 3,
  });
  assert.equal(job.status, "paid");
  assert.equal(job.capability, "data.extract.json");
  assert.equal(job.bids.length, 2);
  assert.equal(job.bids.some((bid: { name: string }) => bid.name === "Receipt Atlas"), false);
  assert.deepEqual(job.evidence.artifact, { kind: "fields", fields: { project: "Beacon", release: "5.1", owner: "Operations" } });
  assert.equal(job.evidence.checks.every((check: { passed: boolean }) => check.passed), true);
  assert.match(job.specHash, /^0x[\da-f]{64}$/);
});

test("a code solver delivers a bounded expression for the buyer's own test cases", async () => {
  const job = await submitJob({
    work: { capability: "code.implement.expression", brief: "Return the square of the input plus two.",
      cases: [{ input: 2, expected: 6 }, { input: -3, expected: 11 }, { input: 4, expected: 18 }] },
    maxFee: "5.00", minutes: 3,
  });
  assert.equal(job.status, "paid");
  assert.equal(job.bids.length, 2);
  assert.equal(job.bids.some((bid: { name: string }) => bid.name === "Ledger Scout"), false);
  assert.equal(job.evidence.artifact.kind, "program");
  assert.equal(job.evidence.checks.filter((check: { passed: boolean }) => check.passed).length, 3);
});

test("a short transfer returns the whole fee budget after the circuit rejects it", async () => {
  const result = await submit("short");
  assert.equal(result.status, "refunded");
  assert.equal(result.evidence.actual, "117.50");
  assert.equal(result.policyEvaluated, false);
  assert.equal(result.settlement.paid, "0.00");
  assert.equal(result.settlement.refunded, "5.00");
});

test("a budget below both bids leads to a no-match refund", async () => {
  const result = await submit("matched", "1.00");
  assert.equal(result.status, "no_match");
  assert.equal(result.bids.length, 0);
  assert.equal(result.settlement.refunded, "1.00");
});

test("two concurrently funded jobs retain their own invoice receipts and outcomes", async () => {
  const [correct, short] = await Promise.all([submit("matched"), submit("short")]);
  assert.equal(correct.status, "paid");
  assert.equal(short.status, "refunded");
  assert.notEqual(correct.id, short.id);
  assert.notEqual(correct.evidence.transaction, short.evidence.transaction);
});

test("buyer priorities rank the same competing solvers differently", async () => {
  const balanced = await submit("matched", "5.00", "balanced");
  const lowCost = await submit("matched", "5.00", "lowest_fee");
  const fastest = await submit("matched", "5.00", "fastest");
  assert.equal(balanced.winner.name, "Ledger Scout");
  assert.equal(lowCost.winner.name, "Chain Indexer");
  assert.equal(fastest.winner.name, "Receipt Atlas");
  assert.equal(balanced.bids.length, 3);
  assert.equal(balanced.bids[0].solver, balanced.winner.solver);
  assert.ok(balanced.bids[0].score > balanced.bids[1].score);
  const next = await submit("matched", "5.00", "balanced");
  assert.equal(next.winner.history.verified, balanced.winner.history.verified + 1);
});
