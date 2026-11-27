import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startApplication } from "../src/server.ts";

let app: Awaited<ReturnType<typeof startApplication>>;
before(async () => { app = await startApplication({ port: 0, bidWindowMs: 850 }); });
after(async () => { await app?.close(); });

async function submit(scenario: string, maxFee = "5.00") {
  const response = await fetch(app.url + "/api/intents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scenario, maxFee, minutes: 3 }),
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
  assert.equal(result.winner.name, "Chain Indexer");
  assert.equal(result.winner.fee, "1.60");
  assert.equal(result.settlement.paid, "1.60");
  assert.equal(result.settlement.refunded, "3.40");
  assert.match(result.settlement.transaction, /^0x[\da-f]{64}$/i);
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
