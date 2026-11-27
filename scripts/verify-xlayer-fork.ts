import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { startApplication } from "../src/server.ts";

const app = await startApplication({ port: 0, bidWindowMs: 1100, xlayerFork: true });
try {
  const catalog = await fetch(app.url + "/api/catalog").then((response) => response.json());
  assert.equal(catalog.processorSource, "xlayer-fork");
  assert.match(catalog.publication, /^0x[\da-f]{64}$/i);
  assert.match(catalog.forkBlock, /^[1-9]\d*$/);
  for (const [scenario, status, paid, refunded] of [
    ["matched", "paid", "2.40", "2.60"],
    ["short", "refunded", "0.00", "5.00"],
  ]) {
    const posted = await fetch(app.url + "/api/intents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenario, maxFee: "5.00", minutes: 3, selection: "balanced" }),
    });
    assert.equal(posted.status, 202);
    const { id } = await posted.json();
    for (let attempt = 0; ; attempt++) {
      const job = await fetch(app.url + "/api/intents/" + id).then((response) => response.json());
      if (job.status === "interrupted") assert.fail("An X Layer fork job was interrupted: " + id);
      if (job.settlement) {
        assert.equal(job.status, status);
        assert.equal(job.bids.length, 3);
        assert.equal(job.policyEvaluated, status === "paid");
        assert.equal(job.settlement.paid, paid);
        assert.equal(job.settlement.refunded, refunded);
        console.log(status + " via X Layer processor · " + job.settlement.gasUsed + " gas · " + job.settlement.transaction);
        break;
      }
      if (attempt === 179) assert.fail("X Layer fork job timed out: " + id);
      await wait(1000);
    }
  }
  console.log("X Layer block " + catalog.forkBlock + " · processor " + catalog.processor + " · fork circuit #" + catalog.circuitId);
  console.log("Invoice netlist " + catalog.netlistHash);
} finally {
  await app.close();
}
