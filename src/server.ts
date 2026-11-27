import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Hex } from "viem";
import { getAddress } from "viem";
import { projectRoot, startChain } from "./chain.ts";
import { createExchange, DuplicateRequest, NoAvailableSolver } from "./exchange.ts";
import { feedProofSchema, leaseSchema, offerSchema, resultSchema } from "./solver-protocol.ts";
import { selectionModes } from "./selection.ts";
import { extractCapability, expressionCapability, invoice, invoiceCapability, sampleWork, scenarioSchema, validWork, workRequestSchema } from "./work.ts";
import { catalog, categoryList, defaultChecklist, demoCapabilities } from "./catalog.ts";
import { openSession } from "./session.ts";
import { interpretIntent, routeRequestSchema } from "./routing.ts";
import { connectLiveChain, loadLiveConfiguration } from "./live-chain.ts";
import { openLiveState } from "./live-state.ts";
import { handoffSchema } from "./handoff.ts";

const requestSchema = z.object({
  scenario: scenarioSchema.optional(),
  work: workRequestSchema.optional(),
  handoff: handoffSchema.optional(),
  maxFee: z.string().regex(/^(?:0|[1-9][0-9]?)\.[0-9]{2}$/).refine((value) => value !== "0.00"),
  minutes: z.number().int().min(1).max(120),
  selection: z.enum(selectionModes).default("balanced"),
  requestId: z.uuidv4().optional(),
}).strict();

const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
} as const;

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    throw new Error("Send JSON to submit a job.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > 49152) throw new Error("Request is too large.");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function stopWorker(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 2500).unref();
    child.once("exit", () => { clearTimeout(force); resolve(); });
    child.kill();
  });
}

type TestSettings = { port?: number; bidWindowMs?: number; xlayerFork?: boolean; autoSolvers?: boolean; sessionDir?: string };
export const startTestApplication = (settings: TestSettings = {}) => startApplication({ ...settings, testFixtures: true });

export async function startApplication({ port = 4176, bidWindowMs, xlayerFork = false, autoSolvers = true, sessionDir, testFixtures = false }:
  TestSettings & { testFixtures?: boolean } = {}) {
  if (!testFixtures && (xlayerFork || sessionDir)) throw new Error("The fork and test session options require integration fixtures.");
  if (xlayerFork && sessionDir) throw new Error("An offline session cannot be combined with the X Layer fork demo.");
  const live = testFixtures ? undefined : await loadLiveConfiguration();
  const html = await readFile(join(projectRoot, "web", "index.html"));
  const css = await readFile(join(projectRoot, "web", "styles.css"));
  const js = await readFile(join(projectRoot, "web", "app.js"));
  const assetBody = { "index.html": html, "styles.css": css, "app.js": js };
  const session = sessionDir ? openSession(sessionDir) : undefined;
  const chain = await (live ? connectLiveChain(live.config) : startChain({ xlayerFork, snapshot: session?.checkpoint?.chain })).catch((error: unknown) => {
    session?.close();
    throw error;
  });
  const state = live && openLiveState(live.config.AGENT_INTENTS_STATE_DIR, chain.escrow + ":" + chain.buyer.address + ":" + chain.policyHash);
  const access = live ? Buffer.from("Basic " + Buffer.from("operator:" + live.config.WORKSPACE_ACCESS_TOKEN).toString("base64")) : undefined;
  let exchange: ReturnType<typeof createExchange>;
  try {
    exchange = createExchange(chain, bidWindowMs ?? (live ? 15000 : 3000), state?.exchange ?? session?.checkpoint?.exchange,
      live && state ? { save: state.save, allowlist: live.allowlist } : undefined);
  } catch (error) {
    chain.stop();
    state?.close();
    session?.close();
    throw error;
  }
  const demoSolvers: ChildProcess[] = [];

  const server = createServer(async (request, response) => {
    const host = request.headers.host ?? "";
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com");
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host)) {
      return json(response, 403, { error: "Open this workspace from the loopback address." });
    }
    const origin = request.headers.origin;
    if (origin && origin !== "http://" + host) {
      return json(response, 403, { error: "Cross-origin requests are disabled." });
    }
    const path = (request.url ?? "/").split("?", 1)[0];
    const method = request.method;
    const workerRoute = (method === "GET" && (path === "/api/catalog" || /^\/api\/solvers\/0x[\da-f]{40}\/jobs$/i.test(path))) ||
      (method === "POST" && (path === "/api/solvers" || /^\/api\/intents\/0x[\da-f]{64}\/(?:bids|results)$/.test(path)));
    if (access && !workerRoute) {
      const presented = Buffer.from(request.headers.authorization ?? "");
      if (presented.length !== access.length || !timingSafeEqual(access, presented)) {
        response.setHeader("WWW-Authenticate", 'Basic realm="Agent Intents workspace", charset="UTF-8"');
        return json(response, 401, { error: "Sign in to the workspace as the operator." });
      }
    }
    const asset = assets[path as keyof typeof assets];
    if (method === "GET" && asset) {
      response.writeHead(200, { "Content-Type": asset[1] });
      response.end(assetBody[asset[0]]);
      return;
    }

    try {
      if (method === "GET" && path === "/api/catalog") {
        return json(response, 200, {
          testFixtures, tokenSymbol: "tokenSymbol" in chain ? chain.tokenSymbol : "dUSD",
          eligible: exchange.eligible, chainId: chain.domain.chainId, escrow: chain.escrow,
          processor: chain.processor, circuitId: chain.circuitId.toString(), gates: chain.policy.gates, netlistHash: chain.policy.hash,
          processorSource: chain.processorSource, token: chain.token,
          ...("rpcUrl" in chain ? { rpcUrl: chain.rpcUrl, publication: chain.publication, forkBlock: chain.forkBlock?.toString() } : {}),
          ...(testFixtures ? { invoice, capability: invoiceCapability, samples: sampleWork, defaultChecklist, savesOnShutdown: Boolean(session) } : {}),
          availability: exchange.availability,
          categories: categoryList, catalog: testFixtures ? catalog : catalog.filter(({ id }) => id !== invoiceCapability),
          sessionId: live ? chain.escrow + "." + chain.buyer.address : session?.id,
        });
      }
      if (method === "GET" && path === "/api/agents" && live) return json(response, 200, exchange.agents());
      if (method === "GET" && path === "/api/jobs" && live) return json(response, 200, exchange.list());
      if (method === "POST" && path === "/api/route") {
        const input = routeRequestSchema.safeParse(await readJson(request).catch(() => undefined));
        if (!input.success) return json(response, 400, { error: "Enter a request of up to 5,500 characters." });
        return json(response, 200, interpretIntent(input.data, exchange.availability, testFixtures));
      }
      if (method === "POST" && path === "/api/solvers") {
        const registration = leaseSchema.safeParse(await readJson(request).catch(() => undefined));
        if (!registration.success) return json(response, 400, { error: "Provide a signed solver lease." });
        if (!await exchange.register(registration.data)) return json(response, 403, { error: "Solver lease declined." });
        return json(response, 200, { expires: registration.data.validUntil });
      }
      const solverFeed = /^\/api\/solvers\/(0x[\da-f]{40})\/jobs$/i.exec(path);
      if (method === "GET" && solverFeed) {
        const proof = feedProofSchema.safeParse({
          validUntil: Number(request.headers["x-solver-expires"]), signature: request.headers["x-solver-proof"],
        });
        if (!proof.success) return json(response, 403, { error: "Provide a signed feed request." });
        const jobs = await exchange.feed(getAddress(solverFeed[1].toLowerCase()), proof.data.validUntil, proof.data.signature);
        return jobs ? json(response, 200, jobs) : json(response, 403, { error: "Solver feed access denied." });
      }
      if (method === "POST" && path === "/api/intents") {
        const body = await readJson(request).catch(() => undefined);
        const input = requestSchema.safeParse(body);
        if (!input.success) {
          const first = input.error.issues[0];
          return json(response, 400, { error: first?.path[0] === "work" ?
            "Check the task inputs and include a checklist when buyer review is required." :
            "Choose a supported task, enter a budget from $0.01 to $99.99, and allow 1–120 minutes." });
        }
        const { scenario, work: requested, handoff, maxFee, minutes, selection, requestId } = input.data;
        const work = requested ?? (scenario ? { capability: invoiceCapability, scenario } as const : undefined);
        if (!work || (scenario && requested)) return json(response, 400, { error: "Provide one task specification." });
        if (live && (!requestId || work.capability === invoiceCapability)) {
          return json(response, 400, { error: "Submit a live request with a request ID and supported work." });
        }
        if (!validWork(work)) {
          return json(response, 400, { error: "Use exactly one nonempty Project, Release, and Owner line." });
        }
        if (handoff && (work.capability !== extractCapability || maxFee === "0.01" || !requestId)) {
          return json(response, 400, { error: "A two-step request needs release details, a request ID and a total fee of at least 0.02." });
        }
        return json(response, 202, await exchange.create(work, maxFee, minutes, selection, requestId, handoff && { handoff }));
      }
      const match = /^\/api\/intents\/(0x[\da-f]{64})(?:\/(refund|review|bids|results))?$/.exec(path);
      if (match) {
        const id = match[1] as Hex;
        if (method === "GET" && !match[2]) {
          const job = exchange.get(id);
          if (job) return json(response, 200, job);
        }
        if (method === "GET" && match[2] === "review") {
          const key = request.headers["x-review-key"];
          const context = exchange.reviewContext(id, typeof key === "string" ? key : "");
          return context ? json(response, 200, context) : json(response, 403, { error: "This review belongs to the buyer." });
        }
        if (method === "POST" && match[2] === "bids") {
          const offer = offerSchema.safeParse(await readJson(request).catch(() => undefined));
          if (!offer.success) return json(response, 400, { error: "Provide one signed bid within the job terms." });
          if (!await exchange.bid(id, offer.data)) return json(response, 409, { error: "Bid declined." });
          return json(response, 200, { received: true });
        }
        if (method === "POST" && match[2] === "results") {
          const evidence = resultSchema.safeParse(await readJson(request).catch(() => undefined));
          if (!evidence.success) return json(response, 400, { error: "Provide the submission transaction and a valid result." });
          if (!await exchange.result(id, evidence.data)) return json(response, 409, { error: "Evidence does not match an awarded submission." });
          return json(response, 200, { received: true });
        }
        if (method === "POST" && match[2] === "refund") {
          if (await exchange.refund(id)) return json(response, 200, exchange.get(id));
          return json(response, 409, { error: "This job is not ready for a timeout refund." });
        }
        if (method === "POST" && match[2] === "review") {
          const review = z.object({ accept: z.boolean(), reviewKey: z.string().regex(/^[\da-f]{64}$/).optional() }).strict()
            .safeParse(await readJson(request).catch(() => undefined));
          if (!review.success) return json(response, 400, { error: "Provide the review decision and access key." });
          const recorded = await exchange.review(id, review.data.accept, review.data.reviewKey ?? "");
          if (recorded === "recorded") return json(response, 200, exchange.get(id));
          return recorded === "unauthorized" ? json(response, 403, { error: "This review belongs to the buyer." }) :
            json(response, 409, { error: "This job is not awaiting review." });
        }
      }
      return json(response, 404, { error: "Page or job unavailable." });
    } catch (error) {
      if (error instanceof NoAvailableSolver) return json(response, 409, { error: "No approved agent is connected for this task. No fee was locked." });
      if (error instanceof DuplicateRequest) return json(response, 409, { error: "This confirmation was already used with different terms. Review the request again." });
      if (!live) console.error(error);
      else console.error("Live workspace request failed.");
      return json(response, 500, { error: "The workspace could not complete this request." });
    }
  });

  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", accept);
    });
  } catch (error) {
    chain.stop();
    await exchange.stop();
    session?.close();
    state?.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Invalid application address");
  const url = "http://127.0.0.1:" + address.port;
  let closing: Promise<void> | undefined;
  function close(save = true) {
    closing ??= (async () => {
      try {
        const closed = new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
        await Promise.all(demoSolvers.map(stopWorker));
        await closed;
        await exchange.stop();
        if (save && session && "snapshot" in chain) session.save(await chain.snapshot(), exchange.snapshot());
      } finally {
        chain.stop();
        session?.close();
        state?.close();
      }
    })();
    return closing;
  }
  if (testFixtures && autoSolvers) {
    const profiles = [
      ["Ledger Scout", "2.40", "40", "logs", [invoiceCapability, extractCapability, ...demoCapabilities.slice(0, 5)].join(",")],
      ["Receipt Atlas", "3.10", "6", "receipts", [invoiceCapability, expressionCapability, ...demoCapabilities.slice(5)].join(",")],
      ["Chain Indexer", "1.60", "100", "transactions", [invoiceCapability, extractCapability, expressionCapability, ...demoCapabilities].join(",")],
    ];
    const solverEnvironment: NodeJS.ProcessEnv = {};
    for (const key of ["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"]) {
      if (process.env[key] !== undefined) solverEnvironment[key] = process.env[key];
    }
    const failures: string[] = [];
    for (const [index, profile] of profiles.entries()) {
      const child = spawn(process.execPath, [join(projectRoot, "scripts", "solver.ts"), url, ...profile], {
        detached: true, windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
        env: { ...solverEnvironment, SOLVER_PRIVATE_KEY: session?.workerKey(index) },
      });
      child.on("error", (error) => { failures.push(error.message); });
      child.on("exit", (code) => { if (code !== 0) failures.push(profile[0] + " exited before startup"); });
      demoSolvers.push(child);
    }
    const ready = () => {
      const counts = exchange.availability;
      return counts[invoiceCapability] >= 3 && counts[extractCapability] >= 2 && counts[expressionCapability] >= 2
        && demoCapabilities.every((capability) => counts[capability] >= 2);
    };
    const readyBy = Date.now() + (xlayerFork ? 45000 : 12000);
    while (!ready() && !failures.length && Date.now() < readyBy) await wait(100);
    if (!ready()) {
      await close(false);
      throw new Error("The sample solver processes did not join. " + failures.join(" "));
    }
  }

  exchange.resume();
  return { url, close: () => close() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const sessionFlag = args.indexOf("--session-dir");
  const sessionDir = sessionFlag >= 0 ? args[sessionFlag + 1] : undefined;
  if (sessionFlag >= 0 && (!sessionDir || sessionDir.startsWith("--"))) {
    throw new Error("Pass a local folder after --session-dir.");
  }
  const app = await startApplication({
    port: Number(process.env.PORT ?? "4176"), xlayerFork: process.argv.includes("--xlayer-fork"),
    autoSolvers: !process.argv.includes("--external-only"), testFixtures: process.argv.includes("--integration-fixtures"),
    sessionDir: sessionDir && resolve(sessionDir),
  });
  console.log("Agent Intents is ready at " + app.url);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void app.close().catch((error: unknown) => {
      console.error("Could not save and close Agent Intents", error);
      process.exitCode = 1;
    }));
  }
}
