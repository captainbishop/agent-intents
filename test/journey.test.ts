import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startTestApplication } from "../web/app/server.ts";

let app: Awaited<ReturnType<typeof startTestApplication>>;
before(async () => { app = await startTestApplication({ port: 0, bidWindowMs: 850 }); });
after(async () => { await app?.close(); });

async function submit(scenario: string, maxFee = "5.00", selection?: string) {
  return submitJob({ scenario, maxFee, selection, minutes: 3 });
}

async function interpret(outcome: string, details?: Record<string, string>) {
  const response = await fetch(app.url + "/api/route", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ outcome, details }),
  });
  assert.equal(response.status, 200);
  return response.json();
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

test("an extraction request asks for the source and reaches only the agents that can deliver it", async () => {
  const outcome = "Extract the project, release, and owner into JSON.";
  const missing = await interpret(outcome);
  assert.equal(missing.status, "clarify");
  assert.equal(missing.fields[0].id, "document");
  assert.equal(missing.work, undefined);
  const plan = await interpret(outcome, { document: "Project: Beacon\nRelease: 5.1\nOwner: Operations" });
  assert.equal(plan.status, "ready");
  const job = await submitJob({
    work: plan.work,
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

test("a request that needs an unregistered specialist has no dispatchable proposal", async () => {
  const route = await interpret("Translate the release notes into Spanish.");
  assert.equal(route.status, "unavailable");
  assert.deepEqual(route.steps, [{ title: "Writing and communication", agents: 0 }]);
  assert.equal(route.work, undefined);
});

test("a blocked handoff shows exactly which step needs a connected agent", async () => {
  const route = await interpret("Turn these release notes into a customer update.");
  assert.equal(route.status, "unavailable");
  assert.deepEqual(route.steps, [
    { title: "Extract document fields", agents: 2 },
    { title: "Draft the update", agents: 0 },
  ]);
  assert.equal(route.work, undefined);
});

test("meeting requests ask for availability without dropping constraints the local template cannot handle", async () => {
  const route = await interpret("Can you schedule a 30-minute meeting for our team?");
  assert.equal(route.status, "clarify");
  assert.deepEqual(route.fields.map(({ id }: { id: string }) => id), ["first", "second"]);

  const constrained = await interpret("Find a 30-minute meeting slot after noon.");
  assert.equal(constrained.status, "unavailable");
  assert.equal(constrained.work, undefined);

  const extra = await interpret("Draft a customer update.\nAudience: Customers\nTopic: Launch\nNext step: Reply\nConstraint: Write in Spanish.");
  assert.equal(extra.status, "unavailable");
  assert.equal(extra.work, undefined);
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
