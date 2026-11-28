import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { toHex } from "viem";
import type { Address } from "viem";
import { escrowAbi } from "../web/lib/contracts.ts";
import { startChain } from "./fixtures/chain.ts";
import { createExchange, DuplicateRequest, NoAvailableSolver } from "../web/lib/exchange.ts";
import type { ExchangeSnapshot } from "../web/lib/exchange.ts";
import { connectLiveChain, loadLiveConfiguration } from "../web/lib/live-chain.ts";
import { openLiveState } from "../web/lib/live-state.ts";
import { bidTypes, feedTypes, leaseTypes, paymentRequiredTypes, resultProofTypes, seconds, submitAbi } from "../web/lib/solver-protocol.ts";
import type { SolverOffer } from "../web/lib/solver-protocol.ts";
import { expressionCapability, extractCapability, identifyArtifact } from "../web/lib/work.ts";
import type { Capability } from "../web/lib/work.ts";
import { workspaceHandler } from "../web/app/api/handler.ts";

test("live startup requires an explicit deployment instead of falling back to fixtures", async () => {
  await assert.rejects(loadLiveConfiguration({}), /Live workspace configuration.*XLAYER_ESCROW/);
});

test("a DeWEB buyer can request routing without access to operator or solver routes", async () => {
  const chain = await startChain({ chainId: 1952 });
  const exchange = createExchange(chain, 1000, undefined, { allowlist: {}, save() {} });
  const origin = "https://123-2-4.tapekit.org";
  const operator = "Basic " + Buffer.from("operator:local-test").toString("base64");
  const authorization = "Bearer " + "a".repeat(43);
  const assetBody = { "index.html": Buffer.alloc(0), "globals.css": Buffer.alloc(0), "app.js": Buffer.alloc(0) };
  const settings = { chain, exchange, live: true, testFixtures: false, access: Buffer.from(operator), assetBody,
    dewebBuyer: { origin, access: Buffer.from(authorization) } };
  const server = createServer(workspaceHandler(settings));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port;
    const headers = { Origin: origin, Authorization: authorization };
    const preflight = await fetch(url + "/api/route", {
      method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,x-workspace-deployment" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/i);
    const foreign = await fetch(url + "/api/catalog", { headers: { ...headers, Origin: "https://124-2-4.tapekit.org" } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(url + "/api/catalog", { headers: { Origin: origin } })).status, 401);
    assert.equal((await fetch(url + "/api/jobs", { headers: { Origin: origin, Authorization: operator } })).status, 401);

    const catalog = await fetch(url + "/api/catalog", { headers });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.headers.get("access-control-allow-origin"), origin);
    const config = await catalog.json();
    assert.equal(config.chainId, 1952);
    assert.equal(config.testFixtures, false);
    const route = await fetch(url + "/api/route", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Workspace-Deployment": config.sessionId },
      body: JSON.stringify({ outcome: "Extract project, release and owner as JSON", details: {} }),
    });
    assert.equal(route.status, 200);
    assert.equal((await fetch(url + "/api/intents", { method: "POST", headers })).status, 409);
    const unavailable = await fetch(url + "/api/intents", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Workspace-Deployment": config.sessionId },
      body: JSON.stringify({ work: { capability: extractCapability, document: "Project: Atlas\nRelease: 2.1\nOwner: Sam" },
        maxFee: "2.00", minutes: 10, requestId: randomUUID() }),
    });
    assert.equal(unavailable.status, 409);
    assert.match((await unavailable.json()).error, /No approved agent is connected/);
    assert.equal((await fetch(url + "/api/jobs", { headers })).status, 200);

    for (const [method, path] of [["GET", "/"], ["GET", "/api/agents"], ["POST", "/api/agents/discover"],
      ["PUT", "/api/agents/" + chain.solvers[0].address], ["POST", "/api/solvers"]]) {
      assert.equal((await fetch(url + path, { method, headers })).status, 404, path);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await exchange.stop();
    chain.stop();
  }
});

test("a live operator request is scoped to the deployment it opened", async () => {
  const chain = await startChain();
  const exchange = createExchange(chain, 1000);
  const assetBody = { "index.html": Buffer.alloc(0), "globals.css": Buffer.alloc(0), "app.js": Buffer.alloc(0) };
  const server = createServer(workspaceHandler({ chain, exchange, live: true, testFixtures: false, assetBody }));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port;
    const { sessionId } = await fetch(url + "/api/catalog").then((response) => response.json());
    assert.equal(sessionId, chain.escrow + "." + chain.buyer.address);
    const stale = { "X-Workspace-Deployment": "1952." + sessionId };
    const draft = "/api/intents/0x" + "a".repeat(64) + "/draft";
    assert.equal((await fetch(url + "/api/jobs", { headers: stale })).status, 409);
    assert.equal((await fetch(url + "/api/intents", { method: "POST", headers: stale })).status, 409);
    assert.equal((await fetch(url + draft, { method: "POST", headers: stale })).status, 409);
    assert.equal((await fetch(url + "/api/intents", { method: "POST", headers: { Origin: url } })).status, 409);
    const current = { "X-Workspace-Deployment": sessionId };
    assert.equal((await fetch(url + "/api/jobs", { headers: current })).status, 200);
    assert.equal((await fetch(url + "/api/intents", { method: "POST", headers: current })).status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await exchange.stop();
    chain.stop();
  }
});

test("an operator admits an independent provider and can withdraw access while an award is being prepared", async ({ mock }) => {
  const ledger = await startChain({ chainId: 1952 });
  const [incumbent, newcomer] = ledger.solvers;
  const key = (account: typeof ledger.buyer) => {
    assert.ok("getHdKey" in account);
    const privateKey = account.getHdKey().privateKey;
    assert.ok(privateKey);
    return toHex(privateKey);
  };
  let holdAward = false;
  let preparingAward = false;
  let resumeAward!: () => void;
  const waitForRemoval = new Promise<void>((resolve) => { resumeAward = resolve; });
  const realFetch = globalThis.fetch;
  mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const rpc = String(input) === ledger.rpcUrl || String(input) === ledger.rpcUrl + "/";
    const method = rpc && typeof options?.body === "string" ? JSON.parse(options.body).method : undefined;
    if (holdAward && (method === "eth_fillTransaction" || method === "eth_estimateGas")) {
      holdAward = false;
      preparingAward = true;
      await waitForRemoval;
    }
    const reply = await realFetch(input, options);
    if (method === "eth_sendRawTransaction") {
      const mined = await realFetch(ledger.rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_mine", params: [] }) });
      assert.equal(mined.ok, true);
      await mined.json();
    }
    return reply;
  });
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-approvals-"));
  const chain = await connectLiveChain({
    XLAYER_NETWORK: "testnet", XLAYER_RPC_URL: ledger.rpcUrl, XLAYER_ESCROW: ledger.escrow,
    XLAYER_SETTLEMENT_TOKEN: ledger.token, TAPEOUT_PROCESSOR: ledger.processor, TAPEOUT_CIRCUIT_ID: ledger.circuitId,
    LIVE_BUYER_PRIVATE_KEY: key(ledger.buyer), LIVE_AWARDER_PRIVATE_KEY: key(ledger.coordinator),
    LIVE_VERIFIER_PRIVATE_KEY: key(ledger.verifier), WORKSPACE_ACCESS_TOKEN: "operator-local-test-only", AGENT_INTENTS_STATE_DIR: directory,
  }).catch(async (error) => {
    ledger.stop();
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  const allowlist = { [incumbent.address]: [extractCapability as Capability] };
  const binding = chain.escrow + ":provider-approvals";
  let state = openLiveState(directory, binding);
  const market = createExchange(chain, 2200, state.exchange, { allowlist, save: state.save });
  const authorization = "Basic " + Buffer.from("operator:local-test").toString("base64");
  const assetBody = { "index.html": Buffer.alloc(0), "globals.css": Buffer.alloc(0), "app.js": Buffer.alloc(0) };
  const settings = { chain, exchange: market, live: true, testFixtures: false, access: Buffer.from(authorization), assetBody };
  const operator = createServer(workspaceHandler(settings));
  const providers = createServer(workspaceHandler({ ...settings, providersOnly: true }));
  async function listen(server: typeof operator) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return "http://127.0.0.1:" + address.port;
  }
  const scope = { Authorization: authorization, "X-Workspace-Deployment": "1952." + chain.escrow + "." + chain.buyer.address };
  const approval = (base: string, wallet: Address, capabilities: Capability[], headers: Record<string, string> = scope, previous: Capability[] = []) =>
    fetch(base + "/api/agents/" + wallet, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities, previous }) });
  const lease = async (account: typeof incumbent, capability = extractCapability as Capability) => {
    const terms = { solver: account.address, capability, name: "Provider " + account.address.slice(0, 6), validUntil: seconds() + 45 };
    const signature = await account.signTypedData({ domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
      message: { ...terms, validUntil: BigInt(terms.validUntil) } });
    return { ...terms, signature };
  };
  const feed = async (base: string, account: typeof incumbent) => {
    const validUntil = seconds() + 45;
    const proof = await account.signTypedData({ domain: chain.domain, types: feedTypes, primaryType: "SolverFeed",
      message: { solver: account.address, validUntil: BigInt(validUntil) } });
    return fetch(base + "/api/solvers/" + account.address + "/jobs", {
      headers: { "X-Solver-Expires": String(validUntil), "X-Solver-Proof": proof },
    });
  };
  try {
    const [operatorUrl, providerUrl] = await Promise.all([listen(operator), listen(providers)]);
    const list = () => fetch(operatorUrl + "/api/agents", { headers: scope }).then((response) => response.json());
    const joinPool = async (account: typeof incumbent, capability?: Capability) => fetch(providerUrl + "/api/solvers", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(await lease(account, capability)),
    });
    assert.equal((await joinPool(newcomer)).status, 403);
    assert.equal((await approval(providerUrl, newcomer.address, [extractCapability])).status, 404);
    assert.equal((await approval(operatorUrl, newcomer.address, [extractCapability], {})).status, 401);
    assert.equal((await approval(operatorUrl, newcomer.address, [extractCapability], { Authorization: authorization })).status, 409);
    assert.equal((await approval(operatorUrl, newcomer.address, [extractCapability], { ...scope, Origin: "https://other.example" })).status, 403);
    assert.equal((await approval(operatorUrl, newcomer.address, ["invoice.reconcile"])).status, 400);
    assert.equal((await approval(operatorUrl, newcomer.address, [extractCapability])).status, 200);
    assert.deepEqual((await list()).find(({ wallet }: { wallet: Address }) => wallet === newcomer.address),
      { wallet: newcomer.address, connected: false, capabilities: [{ id: extractCapability, connected: false }] });
    assert.equal((await joinPool(newcomer, expressionCapability)).status, 403);
    assert.equal((await joinPool(incumbent)).status, 200);
    assert.equal((await joinPool(newcomer)).status, 200);
    assert.equal((await list()).filter(({ connected }: { connected: boolean }) => connected).length, 2);

    const work = { capability: extractCapability, document: "Project: Haven\nRelease: 9.1\nOwner: Folake" };
    const opened = await fetch(operatorUrl + "/api/intents", { method: "POST", headers: { ...scope, "Content-Type": "application/json" },
      body: JSON.stringify({ work, maxFee: "5.00", minutes: 3, selection: "lowest_fee", requestId: randomUUID() }) });
    assert.equal(opened.status, 202);
    const { id } = await opened.json();
    holdAward = true;
    for (const [account, fee] of [[incumbent, 1_000_000n], [newcomer, 2_000_000n]] as const) {
      const offer = { solver: account.address, fee, etaSeconds: 10, validUntil: market.get(id)!.deadline };
      const signature = await account.signTypedData({ domain: chain.domain, types: bidTypes, primaryType: "Bid",
        message: { ...offer, intentId: id, validUntil: BigInt(offer.validUntil) } });
      const bid = await fetch(providerUrl + "/api/intents/" + id + "/bids", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...offer, fee: String(fee), signature }) });
      assert.equal(bid.status, 200);
    }
    for (let attempt = 0; !preparingAward; attempt++) {
      assert.ok(attempt < 80, "The award did not reach the RPC preparation step.");
      await wait(100);
    }
    assert.equal((await approval(operatorUrl, incumbent.address, [], scope, [extractCapability])).status, 200);
    assert.equal((await approval(operatorUrl, incumbent.address, [], scope, [extractCapability])).status, 200);
    assert.equal((await approval(operatorUrl, incumbent.address, [expressionCapability], scope, [extractCapability])).status, 409);
    assert.equal((await joinPool(incumbent)).status, 403);
    assert.equal((await feed(providerUrl, incumbent)).status, 403);
    resumeAward();
    for (let attempt = 0; !market.get(id)?.award; attempt++) {
      assert.ok(attempt < 80, "The remaining provider did not receive the award.");
      await wait(100);
    }
    assert.equal(market.get(id)?.winner?.solver, newcomer.address);
    assert.equal(market.get(id)?.excludedBids[0]?.reason, "provider_unavailable");
    const [assigned] = await (await feed(providerUrl, newcomer)).json();
    assert.equal(assigned.id, id);
    assert.equal(assigned.work.document, work.document);
    assert.equal((await approval(operatorUrl, newcomer.address, [expressionCapability], scope, [extractCapability])).status, 200);
    assert.deepEqual(await (await feed(providerUrl, newcomer)).json(), []);
    const artifact = { kind: "fields", fields: { project: "Haven", release: "9.1", owner: "Folake" } } as const;
    const resultId = identifyArtifact(id, artifact);
    const { transactionHash: submission } = await ledger.write(newcomer, chain.escrow, submitAbi, "submit", [id, resultId]);
    const proof = await newcomer.signTypedData({ domain: chain.domain, types: resultProofTypes, primaryType: "SolverResult",
      message: { intentId: id, submission, resultId } });
    const published = await fetch(providerUrl + "/api/intents/" + id + "/results", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Solver-Result-Proof": proof }, body: JSON.stringify({ artifact, submission }) });
    assert.equal(published.status, 200);
    assert.equal(market.get(id)?.settlement?.paid, "2.00");
    assert.equal(market.get(id)?.policyEvaluated, true);
    await market.stop();
    state.close();
    state = openLiveState(directory, binding);
    const restored = createExchange(chain, 1200, state.exchange, { allowlist, save: state.save });
    try {
      assert.deepEqual(restored.agents().map(({ wallet, connected }) => ({ wallet, connected })),
        [{ wallet: newcomer.address, connected: false }]);
      assert.equal(await restored.register(await lease(incumbent)), false);
      assert.equal(await restored.register(await lease(newcomer)), false);
      assert.equal(await restored.register(await lease(newcomer, expressionCapability)), true);
    } finally {
      await restored.stop();
    }
  } finally {
    resumeAward();
    await Promise.all([operator, providers].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await market.stop();
    state.close();
    ledger.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a DeWEB buyer settles work through the provider listener while operator routes stay private", async () => {
  const chain = await startChain({ chainId: 1952 });
  const [provider, unapproved] = chain.solvers;
  const exchange = createExchange(chain, 2500, undefined, { allowlist: { [provider.address]: [extractCapability] }, save() {} });
  const assetBody = { "index.html": Buffer.from("private workspace"), "globals.css": Buffer.alloc(0), "app.js": Buffer.alloc(0) };
  const authorization = "Basic " + Buffer.from("operator:local-test").toString("base64");
  const settings = { chain, exchange, live: true, testFixtures: false, access: Buffer.from(authorization), assetBody };
  const server = createServer(workspaceHandler({ ...settings, providersOnly: true }));
  const origin = "https://123-2-4.tapekit.org";
  const buyerAccess = "Bearer " + "b".repeat(43);
  const buyer = createServer(workspaceHandler({ ...settings, dewebBuyer: { origin, access: Buffer.from(buyerAccess) } }));
  try {
    async function listen(listener: typeof server) {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(0, "127.0.0.1", resolve);
      });
      const address = listener.address();
      assert.ok(address && typeof address !== "string");
      return "http://127.0.0.1:" + address.port;
    }
    const [url, buyerUrl] = await Promise.all([listen(server), listen(buyer)]);
    const catalog = await fetch(url + "/api/catalog").then((response) => response.json());
    assert.deepEqual(catalog, { testFixtures: false, chainId: chain.domain.chainId, escrow: chain.escrow, token: chain.token });
    const headers = { Authorization: authorization };
    const job = "0x" + "a".repeat(64);
    for (const path of ["/", "/app.js", "/api/agents", "/api/jobs", "/api/intents/" + job, "/api/intents/" + job + "/review"]) {
      assert.equal((await fetch(url + path, { headers })).status, 404, path);
    }
    for (const path of ["/api/route", "/api/intents", "/api/intents/" + job + "/review", "/api/intents/" + job + "/refund", "/api/intents/" + job + "/draft"]) {
      assert.equal((await fetch(url + path, { method: "POST", headers })).status, 404, path);
    }
    for (const [account, expectedStatus] of [[unapproved, 403], [provider, 200]] as const) {
      const validUntil = seconds() + 45;
      const lease = { solver: account.address, capability: extractCapability, name: "Provider", validUntil };
      const signature = await account.signTypedData({ domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
        message: { ...lease, validUntil: BigInt(validUntil) } });
      const joined = await fetch(url + "/api/solvers", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...lease, signature }) });
      assert.equal(joined.status, expectedStatus);
    }
    const feed = url + "/api/solvers/" + provider.address + "/jobs";
    assert.equal((await fetch(feed)).status, 403);
    const validUntil = seconds() + 45;
    const signature = await provider.signTypedData({ domain: chain.domain, types: feedTypes, primaryType: "SolverFeed",
      message: { solver: provider.address, validUntil: BigInt(validUntil) } });
    const signed = await fetch(feed, { headers: { "X-Solver-Expires": String(validUntil), "X-Solver-Proof": signature } });
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), []);

    const work = { capability: extractCapability, document: "Project: Haven\nRelease: 9.1\nOwner: Folake" } as const;
    const buyerHeaders = { Origin: origin, Authorization: buyerAccess };
    const { sessionId } = await fetch(buyerUrl + "/api/catalog", { headers: buyerHeaders }).then((response) => response.json());
    const created = await fetch(buyerUrl + "/api/intents", {
      method: "POST", headers: { ...buyerHeaders, "Content-Type": "application/json", "X-Workspace-Deployment": sessionId },
      body: JSON.stringify({ work, maxFee: "3.00", minutes: 3, requestId: randomUUID() }),
    });
    assert.equal(created.status, 202);
    const { id } = await created.json();
    const offer = { solver: provider.address, fee: 1_000_000n, etaSeconds: 10, validUntil: exchange.get(id)!.deadline };
    const offerSignature = await provider.signTypedData({ domain: chain.domain, types: bidTypes, primaryType: "Bid",
      message: { ...offer, intentId: id, validUntil: BigInt(offer.validUntil) } });
    const bid = await fetch(url + "/api/intents/" + id + "/bids", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...offer, fee: String(offer.fee), signature: offerSignature }) });
    assert.equal(bid.status, 200);
    for (let attempt = 0; !exchange.get(id)?.award; attempt++) {
      assert.ok(attempt < 60, "The provider did not receive an award.");
      await wait(100);
    }
    const paymentNotice = async (signer: typeof provider, expires: number) => {
      const signature = await signer.signTypedData({ domain: chain.domain, types: paymentRequiredTypes, primaryType: "PaymentRequired",
        message: { intentId: id, validUntil: BigInt(expires) } });
      return fetch(url + "/api/intents/" + id + "/payment-required", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ validUntil: expires, signature }) });
    };
    assert.equal((await paymentNotice(unapproved, validUntil)).status, 403);
    assert.equal((await paymentNotice(provider, seconds() - 1)).status, 403);
    assert.equal(exchange.get(id)?.status, "awarded");
    assert.equal((await paymentNotice(provider, validUntil)).status, 200);
    assert.equal(exchange.get(id)?.paymentRequired, true);
    assert.equal(exchange.get(id)?.status, "interrupted");
    assert.equal(exchange.eligible, 0);
    assert.equal(await exchange.refund(id), false);
    const lease = { solver: provider.address, capability: extractCapability, name: "Provider", validUntil } as const;
    const staleLease = await provider.signTypedData({ domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
      message: { ...lease, validUntil: BigInt(validUntil) } });
    assert.equal(await exchange.register({ ...lease, signature: staleLease }), false);
    const activityCount = exchange.get(id)?.activities.length;
    assert.equal((await paymentNotice(provider, validUntil)).status, 200);
    assert.equal(exchange.get(id)?.activities.length, activityCount);
    const artifact = { kind: "fields", fields: { project: "Haven", release: "9.1", owner: "Folake" } } as const;
    const resultId = identifyArtifact(id, artifact);
    const receipt = await chain.write(provider, chain.escrow, submitAbi, "submit", [id, resultId]);
    const submission = receipt.transactionHash;
    const publish = (proof?: string) => fetch(url + "/api/intents/" + id + "/results", {
      method: "POST", headers: { "Content-Type": "application/json", ...(proof ? { "X-Solver-Result-Proof": proof } : {}) },
      body: JSON.stringify({ artifact, submission }),
    });
    assert.equal((await publish()).status, 403, "Unsigned results must be rejected.");
    const types = { SolverResult: [
      { name: "intentId", type: "bytes32" }, { name: "submission", type: "bytes32" }, { name: "resultId", type: "bytes32" },
    ] } as const;
    const proof = (account: typeof provider) => account.signTypedData({ domain: chain.domain, types, primaryType: "SolverResult",
      message: { intentId: id, submission, resultId } });
    assert.equal((await publish(await proof(unapproved))).status, 409);
    assert.equal((await publish(await proof(provider))).status, 200);
    const result = await fetch(buyerUrl + "/api/intents/" + id, { headers: buyerHeaders });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).status, "paid");
    const history = await fetch(buyerUrl + "/api/jobs", { headers: buyerHeaders });
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).map(({ id, status }: { id: string; status: string }) => ({ id, status })), [{ id, status: "paid" }]);
  } finally {
    await Promise.all([server, buyer].map((listener) => new Promise<void>((resolve) => listener.close(() => resolve()))));
    await exchange.stop();
    chain.stop();
  }
});

test("restart can fund the same approved handoff after an interrupted opening", async () => {
  const ledger = await startChain();
  const [extractor, writer] = ledger.solvers;
  const capabilities = [extractCapability, "commission.communication"] as const;
  const allowlist: Record<Address, Capability[]> = { [extractor.address]: [capabilities[0]], [writer.address]: [capabilities[1]] };
  let interruptFirstOpen = true;
  const chain = {
    ...ledger,
    write(...args: Parameters<typeof ledger.write>) {
      if (args[3] === "open" && interruptFirstOpen) {
        interruptFirstOpen = false;
        return Promise.reject(new Error("Connection lost before the transaction was sent"));
      }
      return ledger.write(...args);
    },
    async jobEvents(id: `0x${string}`, fromBlock: bigint) {
      const query = { address: ledger.escrow, abi: escrowAbi, args: { id }, fromBlock, strict: true } as const;
      const events = await Promise.all((["IntentOpened", "SolverAwarded", "JobClosed"] as const).map(async (eventName) =>
        (await ledger.publicClient.getContractEvents({ ...query, eventName }))[0]));
      return { events, finalizedTime: Number((await ledger.publicClient.getBlock()).timestamp) };
    },
  };
  let checkpoint: ExchangeSnapshot | undefined;
  const settings = { allowlist, save(value: ExchangeSnapshot) { checkpoint = structuredClone(value); } };
  const initial = createExchange(chain, 10000, undefined, settings);
  let restored: typeof initial | undefined;
  async function register(exchange: typeof initial) {
    for (const [capability, signer] of [[capabilities[0], extractor], [capabilities[1], writer]] as const) {
      const lease = { solver: signer.address, capability, name: capability, validUntil: seconds() + 45 };
      const signature = await signer.signTypedData({ domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
        message: { ...lease, validUntil: BigInt(lease.validUntil) } });
      assert.equal(await exchange.register({ ...lease, signature }), true);
    }
  }
  try {
    await register(initial);
    const work = { capability: extractCapability, document: "Project: Haven\nRelease: 9.1\nOwner: Folake" } as const;
    const step = { handoff: { audience: "Customers", checklist: ["Use the verified release details."] } };
    const requestId = randomUUID();
    const queued = await initial.create(work, "5.01", 3, "balanced", requestId, step);
    assert.equal(initial.get(queued.id)?.funding, "0x");
    await initial.stop();
    assert.ok(checkpoint);
    restored = createExchange(chain, 10000, checkpoint, settings);
    await register(restored);
    restored.resume();
    for (let attempt = 0; restored.get(queued.id)?.status !== "matching"; attempt++) {
      assert.ok(attempt < 70, "The saved request did not open after restart.");
      await wait(100);
    }
    assert.equal(restored.get(queued.id)?.maxFee, "2.50");
    assert.equal(restored.get(queued.id)?.handoff?.maxFee, "2.51");
    assert.equal((await restored.create(work, "5.01", 3, "balanced", requestId, step)).id, queued.id);
    const opened = await ledger.publicClient.getContractEvents({ address: ledger.escrow, abi: escrowAbi,
      eventName: "IntentOpened", args: { id: queued.id }, fromBlock: 0n, strict: true });
    assert.equal(opened.length, 1);
  } finally {
    await initial.stop();
    await restored?.stop();
    ledger.stop();
  }
});

test("a winning provider can recover its work after restart before its availability lease is renewed", async () => {
  const chain = await startChain();
  const [first, second] = chain.solvers;
  const allowlist: Record<Address, Capability[]> = { [first.address]: [extractCapability], [second.address]: [extractCapability] };
  let checkpoint: ExchangeSnapshot | undefined;
  const market = createExchange(chain, 1200, undefined, {
    allowlist, save: (value) => { checkpoint = structuredClone(value); },
  });
  try {
    const validUntil = seconds() + 45;
    for (const [index, account] of [first, second].entries()) {
      const lease = { solver: account.address, capability: extractCapability, name: "Provider " + (index + 1), validUntil } as const;
      const signature = await account.signTypedData({
        domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
        message: { ...lease, validUntil: BigInt(validUntil) },
      });
      assert.equal(await market.register({ ...lease, signature }), true);
    }
    const work = { capability: extractCapability, document: "Project: Haven\nRelease: 9.1\nOwner: Folake" } as const;
    const { id } = await market.create(work, "5.00", 3, "balanced");
    const job = market.get(id);
    assert.ok(job);
    for (const [index, account] of [first, second].entries()) {
      const offer: Omit<SolverOffer, "signature"> = {
        solver: account.address, fee: BigInt(index + 1) * 1_000_000n, etaSeconds: 10, validUntil: job.deadline,
      };
      const signature = await account.signTypedData({
        domain: chain.domain, types: bidTypes, primaryType: "Bid",
        message: { ...offer, intentId: id, validUntil: BigInt(offer.validUntil) },
      });
      assert.equal(await market.bid(id, { ...offer, signature }), true);
    }
    for (let attempt = 0; !market.get(id)?.award; attempt++) {
      if (attempt === 60) assert.fail("The winning offer was not awarded.");
      await wait(100);
    }
    assert.equal(market.get(id)?.winner?.solver, first.address);
    assert.ok(checkpoint);
    const restored = createExchange(chain, 1200, checkpoint, { save() {}, allowlist });
    const revoked = createExchange(chain, 1200, checkpoint, { save() {}, allowlist: { [first.address]: [expressionCapability] } });
    try {
      const expires = seconds() + 45;
      const proof = (account: typeof first) => account.signTypedData({
        domain: chain.domain, types: feedTypes, primaryType: "SolverFeed",
        message: { solver: account.address, validUntil: BigInt(expires) },
      });
      const winnerProof = await proof(first);
      const losingProof = await proof(second);
      assert.equal(restored.eligible, 0);
      const jobs = await restored.feed(first.address, expires, winnerProof);
      assert.equal(jobs?.[0].state, "awarded");
      assert.deepEqual(jobs?.[0].work, work);
      assert.deepEqual(await restored.feed(second.address, expires, losingProof), []);
      assert.deepEqual(await revoked.feed(first.address, expires, winnerProof), []);
      assert.equal(await restored.feed(first.address, expires, losingProof), undefined);
    } finally {
      await restored.stop();
      await revoked.stop();
    }
  } finally {
    await market.stop();
    chain.stop();
  }
});

test("an expired provider is skipped and the next eligible offer settles", async ({ mock }) => {
  const chain = await startChain();
  const providers = [...chain.solvers, chain.payer];
  const allowlist = Object.fromEntries(providers.map(({ address }): [Address, Capability[]] => [address, [extractCapability]]));
  const realNow = Date.now;
  let offset = 0;
  let awardQueued = false;
  let releaseAward!: () => void;
  const queuedTransaction = new Promise<void>((resolve) => { releaseAward = resolve; });
  type Write = Parameters<typeof chain.write>;
  const queuedChain = {
    ...chain,
    async write(signer: Write[0], address: Write[1], abi: Write[2], name: Write[3], args: Write[4], extra?: bigint | (() => void)) {
      if (name === "award" && !awardQueued) {
        awardQueued = true;
        await queuedTransaction;
      }
      if (typeof extra === "function") extra();
      return chain.write(signer, address, abi, name, args, typeof extra === "bigint" ? extra : undefined);
    },
    async jobEvents() { assert.fail("The queued award should settle without reconciliation."); },
  };
  const market = createExchange(queuedChain, 2300, undefined, { allowlist, save() {} });
  mock.method(Date, "now", () => realNow() + offset);
  try {
    for (const [index, account] of providers.entries()) {
      const lease = { solver: account.address, capability: extractCapability, name: "Provider " + (index + 1),
        validUntil: seconds() + (index === 0 ? 15 : 55) } as const;
      const signature = await account.signTypedData({ domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
        message: { ...lease, validUntil: BigInt(lease.validUntil) } });
      assert.equal(await market.register({ ...lease, signature }), true);
    }
    const work = { capability: extractCapability, document: "Project: Haven\nRelease: 9.1\nOwner: Folake" } as const;
    const { id } = await market.create(work, "5.00", 3, "lowest_fee");
    const deadline = market.get(id)!.deadline;
    for (const [index, account] of providers.entries()) {
      const offer = { solver: account.address, fee: BigInt(index + 1) * 1_000_000n, etaSeconds: 10, validUntil: deadline };
      const signature = await account.signTypedData({ domain: chain.domain, types: bidTypes, primaryType: "Bid",
        message: { ...offer, intentId: id, validUntil: BigInt(deadline) } });
      assert.equal(await market.bid(id, { ...offer, signature }), true);
    }
    for (let attempt = 0; !awardQueued; attempt++) {
      assert.ok(attempt < 70, "The first award did not reach the queue.");
      await wait(100);
    }
    assert.equal(market.eligible, 3);
    const queued = market.get(id)!;
    offset = 16_000;
    assert.equal(market.eligible, 2);
    releaseAward();
    for (let attempt = 0; !market.get(id)?.award; attempt++) {
      assert.ok(attempt < 70, "The next eligible offer did not win.");
      await wait(100);
    }
    const selected = market.get(id)!;
    assert.equal(selected.responses, 3);
    assert.equal(selected.winner?.solver, providers[1].address);
    assert.equal(queued.selectionPending, true);
    assert.equal(queued.bids.length, 3);
    assert.deepEqual(selected.bids.map(({ solver }) => solver), providers.slice(1).map(({ address }) => address));
    assert.deepEqual(selected.excludedBids, [{ solver: providers[0].address, name: "Provider 1", reason: "provider_unavailable" }]);
    const artifact = { kind: "fields", fields: { project: "Haven", release: "9.1", owner: "Folake" } } as const;
    const submission = await chain.write(providers[1], chain.escrow, submitAbi, "submit", [id, identifyArtifact(id, artifact)]);
    assert.equal(await market.result(id, { artifact, submission: submission.transactionHash }), true);
    const completed = market.get(id);
    assert.equal(completed?.status, "paid");
    assert.equal(completed?.policyEvaluated, true);
    assert.equal(completed?.settlement?.paid, "2.00");
    assert.equal(completed?.settlement?.refunded, "3.00");
  } finally {
    releaseAward();
    await market.stop();
    chain.stop();
  }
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
