import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { startChain } from "../src/chain.ts";
import { createExchange, DuplicateRequest, NoAvailableSolver } from "../src/exchange.ts";
import { loadLiveConfiguration } from "../src/live-chain.ts";
import { openLiveState } from "../src/live-state.ts";
import { feedTypes, leaseTypes, seconds } from "../src/solver-protocol.ts";
import { expressionCapability, extractCapability } from "../src/work.ts";

test("live startup requires an explicit deployment instead of falling back to fixtures", async () => {
  await assert.rejects(loadLiveConfiguration({}), /Live workspace configuration.*XLAYER_ESCROW/);
});

test("the live exchange filters leases, hides work before award, and journals idempotent requests", async () => {
  const chain = await startChain();
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-live-"));
  const binding = chain.escrow + ":integration-test";
  const state = openLiveState(directory, binding);
  const [allowed, other] = chain.solvers;
  const market = createExchange(chain, 30000, undefined, {
    save: state.save, allowlist: {
      [allowed.address]: [extractCapability, expressionCapability],
      [chain.verifier.address]: [extractCapability],
    },
  });
  try {
    const work = { capability: extractCapability, document: "Project: Haven\nRelease: 9.1\nOwner: Folake" } as const;
    const key = randomUUID();
    await assert.rejects(market.create(work, "5.00", 3, "balanced", key), NoAvailableSolver);
    assert.equal(market.list().length, 0);
    assert.equal(market.agents().length, 2);
    assert.ok(market.agents().every(({ connected }) => !connected));
    const validUntil = seconds() + 45;
    const register = async (signer: typeof allowed) => {
      const lease = { solver: signer.address, capability: extractCapability, name: "Extractor", validUntil } as const;
      const signature = await signer.signTypedData({
        domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
        message: { ...lease, validUntil: BigInt(validUntil) },
      });
      return market.register({ ...lease, signature });
    };
    assert.equal(await register(other), false);
    assert.equal(await register(allowed), true);
    assert.equal(market.eligible, 1);
    const [connected, offline] = market.agents();
    assert.deepEqual(connected, {
      wallet: allowed.address, name: "Extractor", connected: true,
      capabilities: [{ id: extractCapability, connected: true }, { id: expressionCapability, connected: false }],
    });
    assert.equal(offline.wallet, chain.verifier.address);
    assert.equal(offline.connected, false);
    const job = await market.create(work, "5.00", 3, "balanced", key);
    assert.deepEqual(await market.create(work, "5.00", 3, "balanced", key), job);
    await assert.rejects(market.create(work, "4.00", 3, "balanced", key), DuplicateRequest);
    assert.equal(market.list().length, 1);
    const signature = await allowed.signTypedData({
      domain: chain.domain, types: feedTypes, primaryType: "SolverFeed",
      message: { solver: allowed.address, validUntil: BigInt(validUntil) },
    });
    const feed = await market.feed(allowed.address, validUntil, signature);
    assert.equal(feed?.[0].state, "open");
    assert.equal(feed?.[0].work, undefined);
    assert.equal(feed?.[0].specHash, market.get(job.id)?.specHash);
  } finally {
    await market.stop();
    state.close();
    chain.stop();
  }
  try {
    assert.throws(() => openLiveState(directory, "another-deployment"), /belongs to another deployment/);
    const reopened = openLiveState(directory, binding);
    try {
      assert.equal(reopened.exchange?.jobs.length, 1);
      assert.equal(reopened.exchange?.jobs[0].work.capability, extractCapability);
      assert.equal(reopened.exchange?.jobs[0].status, "matching");
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
