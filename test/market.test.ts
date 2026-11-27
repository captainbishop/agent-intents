import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { startTestApplication } from "../web/app/server.ts";
import { bidTypes, leaseTypes, seconds, submitAbi } from "../web/lib/solver-protocol.ts";
import { extractCapability, identifyArtifact } from "../web/lib/work.ts";

test("an approved request hands only verified fields from the winning extractor to the drafting provider", async () => {
  const app = await startTestApplication({ port: 0, bidWindowMs: 950, autoSolvers: false });
  const calls: { id: string; work: { capability: string; document?: string; source?: string } }[] = [];
  const facts = { project: "Beacon", release: "5.1", owner: "Operations" };
  const draft = { kind: "report", rows: [{ label: "Customer update", value: "Beacon 5.1 is ready. Operations owns the release." }] };
  const executor = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const task = JSON.parse(body);
    calls.push(task);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(request.url === "/extract" ? { kind: "fields", fields: facts } : draft));
  });
  await new Promise<void>((resolve) => executor.listen(0, "127.0.0.1", resolve));
  const addr = executor.address();
  assert.ok(addr && typeof addr !== "string");
  const workers = [
    ["Document provider", "1.75", extractCapability, "extract"],
    ["Writing provider", "2.25", "commission.communication", "draft"],
    ["Second writing provider", "2.40", "commission.communication", "draft"],
  ].map(([name, fee, capability, route]) => spawn(process.execPath, [
    fileURLToPath(new URL("../scripts/solver.ts", import.meta.url)), app.url, name, fee, "10", "logs", capability,
    "--integration-executor",
  ], { windowsHide: true, stdio: "ignore", env: {
    ...process.env, SOLVER_PRIVATE_KEY: "", SOLVER_JOB_FILE: "", SOLVER_EXECUTOR_TOKEN: "",
    SOLVER_EXECUTOR_URL: "http://127.0.0.1:" + addr.port + "/" + route,
  } }));
  const get = (path: string) => fetch(app.url + path).then((response) => response.json());
  const post = (path: string, value: unknown) => fetch(app.url + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  async function until<T>(read: () => Promise<T>, done: (state: T) => boolean) {
    for (let attempt = 0; attempt < 150; attempt++) {
      assert.ok(workers.every((worker) => worker.exitCode === null), "A provider stopped early.");
      const state = await read();
      if (done(state)) return state;
      await wait(100);
    }
    assert.fail("The request did not reach the expected state.");
  }
  try {
    await until(() => get("/api/catalog"), (catalog) => catalog.eligible === 3);
    const outcome = "Turn these release notes into a customer update.";
    const document = "Project: Beacon\nRelease: 5.1\nOwner: Operations\nInternal note: Do not send this line to the writer.";
    const route = await (await post("/api/route", { outcome, details: { document } })).json();
    assert.equal(route.status, "ready");
    assert.equal(route.handoff.audience, "Customers");
    const terms = { work: route.work, handoff: route.handoff, maxFee: "5.00", minutes: 3, requestId: randomUUID() };
    const submitted = await post("/api/intents", terms);
    assert.equal(submitted.status, 202);
    const queued = await submitted.json();
    const parentPath = "/api/intents/" + queued.id;
    const extraction = await until(() => get(parentPath), (job) => Boolean(job.handoff?.id));
    assert.equal(extraction.policyEvaluated, true);
    assert.equal(extraction.status, "paid");
    assert.equal(extraction.maxFee, "2.50");
    const draftPath = "/api/intents/" + extraction.handoff.id;
    const deliverable = await until(() => get(draftPath), (job) => job.status === "awaiting_review");
    assert.equal(deliverable.parent, queued.id);
    assert.equal(deliverable.maxFee, "2.50");
    assert.notEqual(extraction.winner.solver, deliverable.winner.solver);
    assert.equal(deliverable.bids.length, 2);
    assert.equal(deliverable.winner.name, "Writing provider");
    assert.deepEqual(deliverable.evidence.artifact, draft);
    assert.deepEqual(calls.map(({ work }) => work.capability), [extractCapability, "commission.communication"]);
    assert.deepEqual(JSON.parse(calls[1].work.source!).facts, facts);
    assert.ok(!JSON.stringify(calls[1]).includes("Internal note"));
    assert.equal((await post(draftPath + "/review", { accept: true })).status, 403);
    assert.equal((await post(draftPath + "/review", { accept: true, reviewKey: queued.reviewKey })).status, 200);
    assert.deepEqual(await (await post("/api/intents", terms)).json(), queued);
    assert.equal((await get(parentPath)).handoff.status, "paid");
    assert.equal((await get(draftPath)).settlement.paid, "2.25");
    const rejected = await (await post("/api/intents", { ...terms, requestId: randomUUID(),
      work: { ...route.work, document: document.replace("Beacon", "Harbor") },
    })).json();
    const failed = await until(() => get("/api/intents/" + rejected.id), (job) => job.status === "refunded");
    assert.equal(failed.handoff.status, "skipped");
    assert.equal(calls.filter(({ work }) => work.capability === "commission.communication").length, 1);

    const later = { brief: { audience: "Support team", checklist: ["Name the project, release, and owner."] },
      maxFee: "3.00", minutes: 3, requestId: randomUUID() };
    assert.equal((await post("/api/intents/" + rejected.id + "/draft", later)).status, 409);
    const standalone = await (await post("/api/intents", {
      work: route.work, maxFee: "2.00", minutes: 3, requestId: randomUUID(),
    })).json();
    const extractionPath = "/api/intents/" + standalone.id;
    await until(() => get(extractionPath), (job) => job.status === "paid");
    assert.equal((await get(extractionPath)).canDraft, true);
    assert.equal((await post(extractionPath + "/draft", { ...later, work: route.work })).status, 400);
    const submissions = await Promise.all([post(extractionPath + "/draft", later), post(extractionPath + "/draft", later)]);
    assert.deepEqual(submissions.map(({ status }) => status), [202, 202]);
    const [opened, repeated] = await Promise.all(submissions.map((response) => response.json()));
    assert.deepEqual(repeated, opened);
    assert.equal((await post(extractionPath + "/draft", { ...later, requestId: randomUUID() })).status, 409);
    const after = await until(() => get("/api/intents/" + opened.id), (job) => job.status === "awaiting_review");
    assert.equal(after.parent, standalone.id);
    assert.equal(after.maxFee, "3.00");
    assert.equal(after.settlement, undefined);
    const source = await get(extractionPath);
    assert.equal(source.handoff.id, opened.id);
    assert.equal(source.canDraft, false);
    assert.equal(calls.filter(({ work }) => work.capability === extractCapability).length, 3);
    const laterCalls = calls.filter(({ work }) => work.capability === "commission.communication");
    assert.equal(laterCalls.length, 2);
    assert.deepEqual(JSON.parse(laterCalls[1].work.source!).facts, facts);
    assert.equal(JSON.parse(laterCalls[1].work.source!).audience, "Support team");
    assert.ok(!laterCalls[1].work.source!.includes("Internal note"));
    const reviewPath = "/api/intents/" + opened.id + "/review";
    assert.equal((await post(reviewPath, { accept: true, reviewKey: queued.reviewKey })).status, 403);
    assert.equal((await post(reviewPath, { accept: false, reviewKey: opened.reviewKey })).status, 200);
    assert.equal((await get("/api/intents/" + opened.id)).settlement.refunded, "3.00");
    assert.equal((await get(extractionPath)).canDraft, true);
    assert.deepEqual(await (await post(extractionPath + "/draft", later)).json(), opened);
    const retryResponse = await post(extractionPath + "/draft", { ...later, requestId: randomUUID() });
    assert.equal(retryResponse.status, 202);
    const retry = await retryResponse.json();
    assert.notEqual(retry.id, opened.id);
    assert.notEqual(retry.reviewKey, opened.reviewKey);
    const retryPath = "/api/intents/" + retry.id;
    await until(() => get(retryPath), (job) => job.status === "awaiting_review");
    assert.equal((await post(retryPath + "/review", { accept: true, reviewKey: retry.reviewKey })).status, 200);
    assert.equal((await get(retryPath)).settlement.paid, "2.25");
    assert.equal((await get(extractionPath)).handoff.id, retry.id);
  } finally {
    for (const worker of workers) worker.kill();
    await app.close();
    await new Promise<void>((resolve) => executor.close(() => resolve()));
  }
});

test("a fresh solver joins using its own signature and only a live lease counts", async () => {
  const app = await startTestApplication({ port: 0, autoSolvers: false });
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
    assert.equal((await fetch(app.url + "/api/solvers/" + solver.address + "/jobs")).status, 403);
    assert.equal((await getCatalog()).eligible, 1);
  } finally {
    await app.close();
  }
});

test("an independent solver calls its external executor after it wins and returns that work", async () => {
  const app = await startTestApplication({ port: 0, bidWindowMs: 900, autoSolvers: false });
  const received: { id: string; path: string | undefined; idempotencyKey: string | string[] | undefined;
    work: { capability: string; document: string } }[] = [];
  const executor = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, work } = JSON.parse(body);
    received.push({ id, path: request.url, idempotencyKey: request.headers["idempotency-key"], work });
    const input = Object.fromEntries(String(work.document).split("\n").map((line) => line.split(": ")));
    if (input.Project === "Quota") {
      response.writeHead(402, { "PAYMENT-REQUIRED": "provider-pricing" }).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ kind: "fields", fields: { project: input.Project, release: input.Release, owner: input.Owner } }));
  });
  await new Promise<void>((resolve) => executor.listen(0, "127.0.0.1", resolve));
  const addr = executor.address();
  assert.ok(addr && typeof addr !== "string");
  const worker = spawn(process.execPath, [
    fileURLToPath(new URL("../scripts/solver.ts", import.meta.url)), app.url, "Independent Worker", "1.75", "15", "logs", extractCapability,
    "--integration-executor",
  ], { windowsHide: true, stdio: "ignore", env: {
    ...process.env, SOLVER_PRIVATE_KEY: "", SOLVER_JOB_FILE: "", SOLVER_EXECUTOR_TOKEN: "",
    SOLVER_EXECUTOR_URL: "http://127.0.0.1:" + addr.port + "/run",
  } });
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
    const work = { capability: extractCapability, document: "Project: Atlas\nRelease: 6.2\nOwner: Tola" };
    const response = await fetch(app.url + "/api/intents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ work, maxFee: "5.00", minutes: 3 }),
    });
    assert.equal(response.status, 202);
    const { id } = await response.json();
    assert.deepEqual(received, []);
    const result = await until(
      () => fetch(app.url + "/api/intents/" + id).then((response) => response.json()),
      (job) => Boolean(job.settlement),
    );
    assert.equal(result.status, "paid");
    assert.equal(result.winner.name, "Independent Worker");
    assert.equal(result.settlement.paid, "1.75");
    assert.deepEqual(received, [{ id, path: "/run", idempotencyKey: id, work }]);
    assert.deepEqual(result.evidence.artifact, { kind: "fields", fields: { project: "Atlas", release: "6.2", owner: "Tola" } });
    const refused = await fetch(app.url + "/api/intents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ work: { ...work, document: work.document.replace("Atlas", "Quota") }, maxFee: "5.00", minutes: 3 }),
    });
    assert.equal(refused.status, 202);
    const { id: refusedId } = await refused.json();
    const paused = await until(() => fetch(app.url + "/api/intents/" + refusedId).then((reply) => reply.json()),
      (job) => job.status === "interrupted");
    assert.equal(paused.paymentRequired, true);
    assert.equal(paused.settlement, undefined);
    assert.equal((await getCatalog()).eligible, 0);
    assert.equal(received.filter(({ id }) => id === refusedId).length, 1);
  } finally {
    worker.kill();
    await app.close();
    await new Promise<void>((resolve) => executor.close(() => resolve()));
  }
});

test("artifact evidence stays bound to the onchain commitment and wrong work refunds", async () => {
  const app = await startTestApplication({ port: 0, bidWindowMs: 1500, autoSolvers: false });
  try {
    const get = (path: string) => fetch(app.url + path).then((response) => response.json());
    const post = (path: string, body: unknown) => fetch(app.url + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const catalog = await get("/api/catalog");
    const local = defineChain({
      id: catalog.chainId, name: "Test chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [catalog.rpcUrl] } },
    });
    const solver = privateKeyToAccount(generatePrivateKey());
    const domain = { name: "AgentIntents", version: "1", chainId: local.id, verifyingContract: catalog.escrow };
    const terms = { solver: solver.address, name: "Independent Extractor", capability: extractCapability, validUntil: seconds() + 40 };
    const lease = await solver.signTypedData({
      domain, types: leaseTypes, primaryType: "SolverLease", message: { ...terms, validUntil: BigInt(terms.validUntil) },
    });
    assert.equal((await post("/api/solvers", { ...terms, signature: lease })).status, 200);
    const opened = await post("/api/intents", {
      work: { capability: extractCapability, document: "Project: Beacon\nRelease: 5.1\nOwner: Operations" },
      maxFee: "5.00", minutes: 3,
    });
    assert.equal(opened.status, 202);
    const { id } = await opened.json();
    const path = "/api/intents/" + id;
    const deadline = (await get(path)).deadline;
    const offer = { intentId: id, solver: solver.address, fee: 1_750_000n, etaSeconds: 10, validUntil: BigInt(deadline) };
    const bid = await solver.signTypedData({ domain, types: bidTypes, primaryType: "Bid", message: offer });
    assert.equal((await post(path + "/bids", { solver: solver.address, fee: "1750000", etaSeconds: 10, validUntil: deadline, signature: bid })).status, 200);
    for (let attempt = 0; !(await get(path)).award; attempt++) {
      if (attempt === 60) assert.fail("The independent extractor did not receive the job.");
      await wait(100);
    }
    const artifact = { kind: "fields", fields: { project: "Beacon", release: "5.1", owner: "Wrong" } } as const;
    const wallet = createWalletClient({ chain: local, account: solver, transport: http() });
    const client = createPublicClient({ chain: local, transport: http(), pollingInterval: 80 });
    const submission = await wallet.writeContract({
      address: catalog.escrow, abi: submitAbi, functionName: "submit", args: [id, identifyArtifact(id, artifact)],
    });
    assert.equal((await client.waitForTransactionReceipt({ hash: submission })).status, "success");
    const replaced = { ...artifact, fields: { ...artifact.fields, owner: "Operations" } };
    assert.equal((await post(path + "/results", { submission, artifact: replaced })).status, 409);
    assert.equal((await post(path + "/results", { submission, artifact })).status, 200);
    const result = await get(path);
    assert.equal(result.status, "refunded");
    assert.equal(result.policyEvaluated, false);
    assert.equal(result.settlement.paid, "0.00");
    assert.equal(result.settlement.refunded, "5.00");
  } finally {
    await app.close();
  }
});
