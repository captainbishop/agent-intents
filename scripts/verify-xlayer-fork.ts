import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { startTestApplication } from "../web/app/server.ts";
import { expressionCapability, extractCapability, sampleWork } from "../web/lib/work.ts";

const app = await startTestApplication({ port: 0, bidWindowMs: 1100, xlayerFork: true });
try {
  const catalog = await fetch(app.url + "/api/catalog").then((response) => response.json());
  assert.equal(catalog.processorSource, "xlayer-fork");
  assert.match(catalog.publication, /^0x[\da-f]{64}$/i);
  assert.match(catalog.forkBlock, /^[1-9]\d*$/);
  const reviewedWork = {
    capability: "communication.draft",
    source: JSON.stringify({ audience: "Test group", topic: "The release is ready.", nextStep: "Try the new workflow." }),
    checklist: ["Summarize the rollout and include a next step."],
  };
  const cases = [
    { label: "Invoice match", request: { scenario: "matched" }, status: "paid", bids: 3, paid: "2.40" },
    { label: "Short invoice payment", request: { scenario: "short" }, status: "refunded", bids: 3, paid: "0.00" },
    { label: "Data extraction", request: { work: {
      capability: extractCapability, document: sampleWork[extractCapability],
    } }, status: "paid", bids: 2, paid: undefined },
    { label: "Tested expression", request: { work: {
      capability: expressionCapability, ...sampleWork[expressionCapability],
    } }, status: "paid", bids: 2, paid: undefined },
    { label: "Approved communication", request: { work: reviewedWork }, status: "paid", bids: 2, paid: undefined, review: true },
    { label: "Declined communication", request: { work: reviewedWork }, status: "refunded", bids: 2, paid: "0.00", review: false },
  ];
  for (const { label, request, status, bids, paid, review } of cases) {
    const posted = await fetch(app.url + "/api/intents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, maxFee: "5.00", minutes: 3, selection: "balanced" }),
    });
    assert.equal(posted.status, 202, label);
    const { id, reviewKey } = await posted.json();
    let reviewed = false;
    for (let attempt = 0; ; attempt++) {
      const job = await fetch(app.url + "/api/intents/" + id).then((response) => response.json());
      if (job.status === "interrupted") assert.fail("An X Layer fork job was interrupted: " + id);
      if (review !== undefined && !reviewed && job.status === "awaiting_review") {
        assert.equal(job.settlement, undefined);
        const decision = await fetch(app.url + "/api/intents/" + id + "/review", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accept: review, reviewKey }),
        });
        assert.equal(decision.status, 200);
        reviewed = true;
      }
      if (job.settlement) {
        assert.equal(job.status, status, label);
        assert.equal(job.bids.length, bids, label);
        assert.equal(job.policyEvaluated, status === "paid", label);
        if (review !== undefined) assert.ok(reviewed, label);
        assert.equal(job.settlement.paid, paid ?? job.winner.fee, label);
        if (status === "refunded") assert.equal(job.settlement.refunded, "5.00", label);
        console.log(label + " " + status + " via X Layer processor · " + job.settlement.gasUsed + " gas · " + job.settlement.transaction);
        break;
      }
      if (attempt === 179) assert.fail("X Layer fork job timed out: " + id);
      await wait(1000);
    }
  }
  console.log("X Layer block " + catalog.forkBlock + " · processor " + catalog.processor + " · fork circuit #" + catalog.circuitId);
  console.log("Acceptance netlist " + catalog.netlistHash);
} finally {
  await app.close();
}
