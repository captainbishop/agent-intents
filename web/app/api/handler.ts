import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getAddress } from "viem";
import type { Hex } from "viem";
import { DraftUnavailable, DuplicateRequest, NoAvailableSolver } from "../../lib/exchange.ts";
import type { Chain, createExchange } from "../../lib/exchange.ts";
import { feedProofSchema, leaseSchema, offerSchema, resultProofSchema, resultSchema } from "../../lib/solver-protocol.ts";
import { selectionModes } from "../../lib/selection.ts";
import { capabilities, capabilitySchema, extractCapability, invoice, invoiceCapability, sampleWork, scenarioSchema, validWork, workRequestSchema } from "../../lib/work.ts";
import { catalog, categoryList, defaultChecklist } from "../../lib/catalog.ts";
import { interpretIntent, routeRequestSchema } from "../../lib/routing.ts";
import { handoffSchema } from "../../lib/handoff.ts";
import { deploymentAddress } from "../../lib/deployment.ts";
import { agentIdSchema, discoverAgents, discoveryQuery } from "../../lib/registry.ts";
import { xLayerNetworks } from "../../lib/xlayer-rpc.ts";

const requestSchema = z.object({
  scenario: scenarioSchema.optional(),
  work: workRequestSchema.optional(),
  handoff: handoffSchema.optional(),
  maxFee: z.string().regex(/^(?:0|[1-9][0-9]?)\.[0-9]{2}$/).refine((value) => value !== "0.00"),
  minutes: z.number().int().min(1).max(120),
  selection: z.enum(selectionModes).default("balanced"),
  requestId: z.uuidv4().optional(),
}).strict();
const draftRequestSchema = requestSchema.pick({ maxFee: true, minutes: true, selection: true, requestId: true })
  .required({ requestId: true }).extend({ brief: handoffSchema });
const liveCapabilities = z.array(capabilitySchema.exclude([invoiceCapability])).max(capabilities.length - 1);
const approvalSchema = z.object({
  capabilities: liveCapabilities,
  previous: liveCapabilities,
  identity: z.object({ id: agentIdSchema, owner: deploymentAddress }).strict().optional(),
}).strict();
const discoverySchema = z.object({ query: discoveryQuery }).strict();

const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["globals.css", "text/css; charset=utf-8"],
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

type Workspace = {
  chain: Chain;
  exchange: ReturnType<typeof createExchange>;
  live: boolean;
  testFixtures: boolean;
  providersOnly?: boolean;
  hostedBuyer?: { origin: string; access: Buffer };
  access?: Buffer;
  sessionId?: string;
  assetBody: Record<(typeof assets)[keyof typeof assets][0], Buffer>;
};

const jobPath = /^\/api\/intents\/(0x[\da-f]{64})(?:\/(refund|review|bids|results|draft|payment-required))?$/;

function authorized(request: IncomingMessage, expected: Buffer) {
  const presented = Buffer.from(request.headers.authorization ?? "");
  return presented.length === expected.length && timingSafeEqual(expected, presented);
}

export function workspaceHandler({ chain, exchange, live, testFixtures, providersOnly = false, hostedBuyer, access, sessionId, assetBody }: Workspace): RequestListener {
  const testnet = chain.processorSource === "xlayer-testnet";
  const deployment = live ? (testnet ? chain.domain.chainId + "." : "") + chain.escrow + "." + chain.buyer.address : undefined;
  const registryNetwork = chain.domain.chainId === xLayerNetworks.testnet.chainId ? "testnet" :
    chain.domain.chainId === xLayerNetworks.mainnet.chainId ? "mainnet" : undefined;
  return async (request, response) => {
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
    const path = (request.url ?? "/").split("?", 1)[0];
    const method = request.method;
    const job = jobPath.exec(path);
    const action = job?.[2];
    const writesIntent = path === "/api/intents" || action === "review" || action === "refund" || action === "draft";
    if (hostedBuyer) {
      response.setHeader("Vary", "Origin");
      if (origin !== hostedBuyer.origin) return json(response, 403, { error: "Open the published workspace." });
      response.setHeader("Access-Control-Allow-Origin", hostedBuyer.origin);
      const buyerRoute = (verb: unknown) =>
        (verb === "GET" && (path === "/api/catalog" || path === "/api/jobs" || Boolean(job && (!action || action === "review")))) ||
        (verb === "POST" && (path === "/api/route" || writesIntent));
      if (method === "OPTIONS") {
        const requested = request.headers["access-control-request-method"];
        if (typeof requested !== "string" || !buyerRoute(requested)) {
          return json(response, 404, { error: "Buyer route unavailable." });
        }
        response.setHeader("Access-Control-Allow-Methods", requested);
        response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Workspace-Deployment, X-Review-Key");
        response.writeHead(204).end();
        return;
      }
      if (!buyerRoute(method)) return json(response, 404, { error: "Buyer route unavailable." });
      if (!authorized(request, hostedBuyer.access)) return json(response, 401, { error: "Check your buyer access token." });
    } else if (origin && origin !== "http://" + host) {
      return json(response, 403, { error: "Cross-origin requests are disabled." });
    }
    const workerRoute = (method === "GET" && (path === "/api/catalog" || /^\/api\/solvers\/0x[\da-f]{40}\/jobs$/i.test(path))) ||
      (method === "POST" && (path === "/api/solvers" || action === "bids" || action === "results" || action === "payment-required"));
    if (providersOnly && !workerRoute) return json(response, 404, { error: "Provider route unavailable." });
    if (!hostedBuyer && access && !workerRoute && !authorized(request, access)) {
      response.setHeader("WWW-Authenticate", 'Basic realm="Routemill workspace", charset="UTF-8"');
      return json(response, 401, { error: "Sign in to the workspace as the operator." });
    }
    const expectedDeployment = request.headers["x-workspace-deployment"];
    const approvalPath = method === "PUT" && /^\/api\/agents\/([^/]+)$/.exec(path);
    const discoveryPath = method === "POST" && path === "/api/agents/discover";
    const requireDeployment = live && (approvalPath || discoveryPath ||
      (method === "POST" && writesIntent && (testnet || origin || request.headers["sec-fetch-mode"])));
    if ((expectedDeployment !== undefined || requireDeployment) && expectedDeployment !== deployment) {
      return json(response, 409, { error: "The workspace deployment changed. Reload this page before continuing." });
    }
    const asset = assets[path as keyof typeof assets];
    if (method === "GET" && asset) {
      response.writeHead(200, { "Content-Type": asset[1] });
      response.end(assetBody[asset[0]]);
      return;
    }

    try {
      if (method === "GET" && path === "/api/catalog") {
        const providerCatalog = { testFixtures, chainId: chain.domain.chainId, escrow: chain.escrow, token: chain.token };
        if (providersOnly) return json(response, 200, providerCatalog);
        return json(response, 200, {
          ...providerCatalog, tokenSymbol: "tokenSymbol" in chain ? chain.tokenSymbol : "dUSD",
          eligible: exchange.eligible,
          processor: chain.processor, circuitId: chain.circuitId.toString(), gates: chain.policy.gates, netlistHash: chain.policy.hash,
          processorSource: chain.processorSource,
          ...("rpcUrl" in chain ? { rpcUrl: chain.rpcUrl, publication: chain.publication, forkBlock: chain.forkBlock?.toString() } : {}),
          ...(testFixtures ? { invoice, capability: invoiceCapability, samples: sampleWork, defaultChecklist, savesOnShutdown: Boolean(sessionId) } : {}),
          availability: exchange.availability,
          categories: categoryList, catalog: testFixtures ? catalog : catalog.filter(({ id }) => id !== invoiceCapability),
          sessionId: deployment ?? sessionId,
        });
      }
      if (method === "GET" && path === "/api/agents" && live) return json(response, 200, exchange.agents());
      if (discoveryPath && live && access && registryNetwork) {
        const input = discoverySchema.safeParse(await readJson(request).catch(() => undefined));
        if (!input.success) return json(response, 400, { error: "Enter a name, skill or valid registry ID." });
        const result = await discoverAgents(chain.publicClient, registryNetwork, input.data.query).catch(() => undefined);
        if (!result) return json(response, 503, { error: "Agent search is unavailable. Try again or enter a provider wallet directly." });
        return json(response, 200, result);
      }
      if (approvalPath && live && access) {
        const wallet = deploymentAddress.safeParse(approvalPath[1]);
        if (!wallet.success) return json(response, 400, { error: "Enter a valid provider wallet address." });
        const input = approvalSchema.safeParse(await readJson(request).catch(() => undefined));
        if (!input.success) return json(response, 400, { error: "Choose capabilities from the live workspace." });
        const identity = input.data.identity;
        if (identity && input.data.capabilities.length) {
          const result = registryNetwork && await discoverAgents(chain.publicClient, registryNetwork, identity.id.toString()).catch(() => undefined);
          if (!result || result.unavailable) return json(response, 503, { error: "The workspace couldn’t recheck this registration. Try again." });
          const [registered] = result.agents;
          if (registered?.wallet !== wallet.data || registered?.owner !== identity.owner) {
            return json(response, 409, { error: "This agent’s registration changed. Look it up again before approving it." });
          }
        }
        const saved = exchange.setApproval(wallet.data, input.data.capabilities, input.data.previous);
        if (saved === "saved") return json(response, 200, exchange.agents());
        if (saved === "conflict") return json(response, 409, { error: "Agent access changed. Reopen the editor to see the latest access." });
      }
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
      if (job) {
        const id = job[1] as Hex;
        if (method === "GET" && !action) {
          const status = exchange.get(id);
          if (status) return json(response, 200, status);
        }
        if (method === "GET" && action === "review") {
          const key = request.headers["x-review-key"];
          const context = exchange.reviewContext(id, typeof key === "string" ? key : "");
          return context ? json(response, 200, context) : json(response, 403, { error: "This review belongs to the buyer." });
        }
        if (method === "POST" && action === "draft") {
          const input = draftRequestSchema.safeParse(await readJson(request).catch(() => undefined));
          if (!input.success) return json(response, 400, { error: "Provide an audience, acceptance checklist, max fee, and deadline for the draft." });
          const { brief, maxFee, minutes, selection, requestId } = input.data;
          return json(response, 202, await exchange.createDraft(id, brief, maxFee, minutes, selection, requestId));
        }
        if (method === "POST" && action === "bids") {
          const offer = offerSchema.safeParse(await readJson(request).catch(() => undefined));
          if (!offer.success) return json(response, 400, { error: "Provide one signed bid within the job terms." });
          if (!await exchange.bid(id, offer.data)) return json(response, 409, { error: "Bid declined." });
          return json(response, 200, { received: true });
        }
        if (method === "POST" && action === "results") {
          const proof = resultProofSchema.safeParse(request.headers["x-solver-result-proof"]);
          if (providersOnly && !proof.success) return json(response, 403, { error: "Provide the winning solver's result signature." });
          const evidence = resultSchema.safeParse(await readJson(request).catch(() => undefined));
          if (!evidence.success) return json(response, 400, { error: "Provide the submission transaction and a valid result." });
          if (!await exchange.result(id, evidence.data, proof.data)) return json(response, 409, { error: "Evidence does not match an awarded submission." });
          return json(response, 200, { received: true });
        }
        if (method === "POST" && action === "payment-required") {
          const notice = feedProofSchema.safeParse(await readJson(request).catch(() => undefined));
          if (!notice.success) return json(response, 400, { error: "Provide a signed payment notice." });
          if (!await exchange.paymentRequired(id, notice.data.validUntil, notice.data.signature)) {
            return json(response, 403, { error: "The payment notice could not be verified." });
          }
          return json(response, 200, { received: true });
        }
        if (method === "POST" && action === "refund") {
          if (await exchange.refund(id)) return json(response, 200, exchange.get(id));
          return json(response, 409, { error: "This job is not ready for a timeout refund." });
        }
        if (method === "POST" && action === "review") {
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
      if (error instanceof DraftUnavailable) return json(response, 409, { error: error.message });
      if (!live) console.error(error);
      else console.error("Live workspace request failed.");
      return json(response, 500, { error: "The workspace could not complete this request." });
    }
  };
}
