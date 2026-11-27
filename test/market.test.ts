import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startApplication } from "../src/server.ts";

test("a fresh solver joins using its own signature and only a live lease counts", async () => {
  const app = await startApplication({ port: 0, autoSolvers: false });
  try {
    const getCatalog = () => fetch(app.url + "/api/catalog").then((response) => response.json());
    const { escrow, chainId, eligible } = await getCatalog();
    assert.equal(eligible, 0);
    const solver = privateKeyToAccount(generatePrivateKey());
    const stranger = privateKeyToAccount(generatePrivateKey());
    const terms = { solver: solver.address, name: "Field Solver", capability: "invoice.reconcile" };
    const validUntil = Math.floor(Date.now() / 1000) + 40;
    const register = async (signer: typeof solver, expiration: number) => {
      const signature = await signer.signTypedData({
        domain: { name: "AgentIntents", version: "1", chainId, verifyingContract: escrow },
        primaryType: "SolverLease",
        types: {
          SolverLease: [
            { name: "solver", type: "address" }, { name: "name", type: "string" },
            { name: "capability", type: "string" }, { name: "validUntil", type: "uint64" },
          ],
        },
        message: { ...terms, validUntil: BigInt(expiration) },
      });
      return fetch(app.url + "/api/solvers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...terms, validUntil: expiration, signature }),
      });
    };
    assert.equal((await register(stranger, validUntil)).status, 403);
    assert.equal((await register(solver, validUntil - 60)).status, 403);
    assert.equal((await register(solver, validUntil)).status, 200);
    assert.equal((await register(solver, validUntil)).status, 200);
    assert.equal((await getCatalog()).eligible, 1);
  } finally {
    await app.close();
  }
});

test("a solver launched outside the coordinator can find, win, and complete the job", async () => {
  const app = await startApplication({ port: 0, bidWindowMs: 900, autoSolvers: false });
  const worker = spawn(process.execPath, [
    fileURLToPath(new URL("../scripts/solver.ts", import.meta.url)), app.url, "Independent Worker", "1.75", "15", "receipts",
  ], { windowsHide: true, stdio: "ignore", env: { ...process.env, SOLVER_PRIVATE_KEY: "" } });
  try {
    async function until<T>(read: () => Promise<T>, done: (state: T) => boolean) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const state = await read();
        if (done(state)) return state;
        if (worker.exitCode !== null) assert.fail("The independent solver stopped early.");
        await wait(100);
      }
      assert.fail("The independent solver did not reach the expected state.");
    }
    const getCatalog = () => fetch(app.url + "/api/catalog").then((response) => response.json());
    await until(getCatalog, (catalog) => catalog.eligible === 1);
    const response = await fetch(app.url + "/api/intents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenario: "matched", maxFee: "5.00", minutes: 3 }),
    });
    assert.equal(response.status, 202);
    const { id } = await response.json();
    const result = await until(
      () => fetch(app.url + "/api/intents/" + id).then((response) => response.json()),
      (job) => Boolean(job.settlement),
    );
    assert.equal(result.status, "paid");
    assert.equal(result.winner.name, "Independent Worker");
    assert.equal(result.settlement.paid, "1.75");
  } finally {
    worker.kill();
    await app.close();
  }
});
