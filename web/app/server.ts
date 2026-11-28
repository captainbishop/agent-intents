import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { projectRoot } from "../lib/repository.ts";
import { createExchange } from "../lib/exchange.ts";
import { extractCapability, expressionCapability, invoiceCapability } from "../lib/work.ts";
import { demoCapabilities } from "../lib/catalog.ts";
import { connectLiveChain, loadLiveConfiguration } from "../lib/live-chain.ts";
import { openLiveState } from "../lib/live-state.ts";
import { workspaceHandler } from "./api/handler.ts";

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

type DewebSettings = { port: number; origin: string; token: string };

export async function startApplication({ port = 4176, providerPort, deweb, bidWindowMs, xlayerFork = false, autoSolvers = true, sessionDir, testFixtures = false }:
  TestSettings & { providerPort?: number; deweb?: DewebSettings; testFixtures?: boolean } = {}) {
  if (!testFixtures && (xlayerFork || sessionDir)) throw new Error("The fork and test session options require integration fixtures.");
  if (xlayerFork && sessionDir) throw new Error("An offline session cannot be combined with the X Layer fork demo.");
  if (providerPort !== undefined && (testFixtures || !Number.isInteger(providerPort) || providerPort < 1 || providerPort > 65535 || providerPort === port)) {
    throw new Error("Set PROVIDER_API_PORT to a separate port from 1 to 65535 for a live deployment.");
  }
  const live = testFixtures ? undefined : await loadLiveConfiguration();
  if (deweb && (live?.config.XLAYER_NETWORK !== "testnet" || !Number.isInteger(deweb.port) ||
    deweb.port < 1 || deweb.port > 65535 || deweb.port === port || deweb.port === providerPort ||
    !/^https:\/\/\d+-2-\d+\.tapekit\.org$/.test(deweb.origin) ||
    !/^[\w-]{32,}$/.test(deweb.token) || deweb.token === live.config.WORKSPACE_ACCESS_TOKEN)) {
    throw new Error("DeWEB buyer access needs X Layer testnet, a separate port and token, and the site’s exact TapeKit HTTPS origin.");
  }
  const [html, css, js] = await Promise.all(["index.html", "globals.css", "app.js"]
    .map((asset) => readFile(new URL(asset, import.meta.url))));
  const assetBody = { "index.html": html, "globals.css": css, "app.js": js };
  const session = sessionDir ? (await import("../../test/fixtures/session.ts")).openSession(sessionDir) : undefined;
  const chain = await (live ? connectLiveChain(live.config) :
    import("../../test/fixtures/chain.ts").then(({ startChain }) => startChain({ xlayerFork, snapshot: session?.checkpoint?.chain }))).catch((error: unknown) => {
    session?.close();
    throw error;
  });
  const statePrefix = chain.processorSource === "xlayer-testnet" ? chain.domain.chainId + ":" : "";
  const state = live && openLiveState(live.config.AGENT_INTENTS_STATE_DIR, statePrefix + chain.escrow + ":" + chain.buyer.address + ":" + chain.policyHash);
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

  const workspace = { chain, exchange, live: Boolean(live), testFixtures, access, sessionId: session?.id, assetBody };
  const server = createServer(workspaceHandler(workspace));
  const listeners = [{ server, port }];
  if (providerPort !== undefined) {
    const providers = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, workspaceHandler({ ...workspace, providersOnly: true }));
    listeners.push({ server: providers, port: providerPort });
  }
  if (deweb) {
    const dewebBuyer = { origin: deweb.origin, access: Buffer.from("Bearer " + deweb.token) };
    const buyers = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, workspaceHandler({ ...workspace, dewebBuyer }));
    listeners.push({ server: buyers, port: deweb.port });
  }

  function closeListeners() {
    return Promise.all(listeners.filter(({ server }) => server.listening).map(({ server }) =>
      new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()))));
  }

  try {
    for (const listener of listeners) {
      await new Promise<void>((accept, reject) => {
        listener.server.once("error", reject);
        listener.server.listen(listener.port, "127.0.0.1", accept);
      });
    }
  } catch (error) {
    try {
      await closeListeners();
      await exchange.stop();
    } finally {
      chain.stop();
      session?.close();
      state?.close();
    }
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Invalid application address");
  const url = "http://127.0.0.1:" + address.port;
  let closing: Promise<void> | undefined;
  function close(save = true) {
    closing ??= (async () => {
      try {
        const closed = closeListeners();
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
  const providerUrl = providerPort === undefined ? undefined : "http://127.0.0.1:" + providerPort;
  const dewebUrl = deweb && "http://127.0.0.1:" + deweb.port;
  return { url, providerUrl, dewebUrl, close: () => close() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const sessionFlag = args.indexOf("--session-dir");
  const sessionDir = sessionFlag >= 0 ? args[sessionFlag + 1] : undefined;
  if (sessionFlag >= 0 && (!sessionDir || sessionDir.startsWith("--"))) {
    throw new Error("Pass a local folder after --session-dir.");
  }
  const { DEWEB_BUYER_PORT, DEWEB_BUYER_ORIGIN, DEWEB_BUYER_TOKEN } = process.env;
  const deweb = DEWEB_BUYER_PORT || DEWEB_BUYER_ORIGIN || DEWEB_BUYER_TOKEN ?
    { port: Number(DEWEB_BUYER_PORT), origin: DEWEB_BUYER_ORIGIN ?? "", token: DEWEB_BUYER_TOKEN ?? "" } : undefined;
  const app = await startApplication({
    port: Number(process.env.PORT ?? "4176"), xlayerFork: process.argv.includes("--xlayer-fork"),
    providerPort: process.env.PROVIDER_API_PORT ? Number(process.env.PROVIDER_API_PORT) : undefined,
    deweb,
    autoSolvers: !process.argv.includes("--external-only"), testFixtures: process.argv.includes("--integration-fixtures"),
    sessionDir: sessionDir && resolve(sessionDir),
  });
  console.log("Agent Intents is ready at " + app.url);
  if (app.providerUrl) console.log("The provider API is listening at " + app.providerUrl);
  if (app.dewebUrl) console.log("The DeWEB buyer API is listening at " + app.dewebUrl);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void app.close().catch((error: unknown) => {
      console.error("Could not save and close Agent Intents", error);
      process.exitCode = 1;
    }));
  }
}
