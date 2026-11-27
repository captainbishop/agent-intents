import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Hex } from "viem";
import { projectRoot, startChain } from "./chain.ts";
import { createExchange, invoice } from "./exchange.ts";

const requestSchema = z.object({
  scenario: z.enum(["matched", "short"]),
  maxFee: z.string().regex(/^(?:0|[1-9][0-9]?)\.[0-9]{2}$/).refine((value) => value !== "0.00"),
  minutes: z.number().int().min(1).max(120),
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
    if (size > 4096) throw new Error("Request is too large.");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export async function startApplication({ port = 4176, bidWindowMs = 3000, xlayerFork = false } = {}) {
  const html = await readFile(join(projectRoot, "web", "index.html"));
  const css = await readFile(join(projectRoot, "web", "styles.css"));
  const js = await readFile(join(projectRoot, "web", "app.js"));
  const assetBody = { "index.html": html, "styles.css": css, "app.js": js };
  const chain = await startChain({ xlayerFork });
  const exchange = createExchange(chain, bidWindowMs);

  const server = createServer(async (request, response) => {
    const host = request.headers.host ?? "";
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com");
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host)) {
      return json(response, 403, { error: "Open this demo from the loopback address." });
    }
    const origin = request.headers.origin;
    if (origin && origin !== "http://" + host) {
      return json(response, 403, { error: "Cross-origin requests are disabled." });
    }
    const path = (request.url ?? "/").split("?", 1)[0];
    const method = request.method;
    const asset = assets[path as keyof typeof assets];
    if (method === "GET" && asset) {
      response.writeHead(200, { "Content-Type": asset[1] });
      response.end(assetBody[asset[0]]);
      return;
    }

    try {
      if (method === "GET" && path === "/api/catalog") {
        return json(response, 200, {
          invoice, eligible: exchange.eligible, chainId: chain.domain.chainId, escrow: chain.escrow,
          processor: chain.processor, circuitId: chain.circuitId.toString(), gates: chain.policy.gates, netlistHash: chain.policy.hash,
          processorSource: chain.processorSource, publication: chain.publication,
        });
      }
      if (method === "POST" && path === "/api/intents") {
        const body = await readJson(request).catch(() => undefined);
        const input = requestSchema.safeParse(body);
        if (!input.success) {
          return json(response, 400, { error: "Choose a payment example, enter a budget from $0.01 to $99.99, and allow 1–120 minutes." });
        }
        const id = await exchange.create(input.data.scenario, input.data.maxFee, input.data.minutes);
        return json(response, 202, { id });
      }
      const match = /^\/api\/intents\/(0x[\da-f]{64})(\/refund)?$/.exec(path);
      if (match) {
        const id = match[1] as Hex;
        if (method === "GET" && !match[2]) {
          const job = exchange.get(id);
          if (job) return json(response, 200, job);
        }
        if (method === "POST" && match[2]) {
          if (await exchange.refund(id)) return json(response, 200, exchange.get(id));
          return json(response, 409, { error: "This job is not ready for a timeout refund." });
        }
      }
      return json(response, 404, { error: "Page or job unavailable." });
    } catch (error) {
      console.error(error);
      return json(response, 500, { error: "The local demo could not complete this request." });
    }
  });

  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", accept);
    });
  } catch (error) {
    chain.stop();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Invalid application address");

  return {
    url: "http://127.0.0.1:" + address.port,
    async close() {
      await new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
      chain.stop();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await startApplication({
    port: Number(process.env.PORT ?? "4176"), xlayerFork: process.argv.includes("--xlayer-fork"),
  });
  console.log("Agent Intents is ready at " + app.url);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void app.close());
  }
}
