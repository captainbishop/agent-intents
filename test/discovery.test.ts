import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { zeroAddress } from "viem";
import type { GetBlockParameters, GetCodeParameters, ReadContractParameters } from "viem";
import { startChain } from "./fixtures/chain.ts";
import { workspaceHandler } from "../web/app/api/handler.ts";
import { createExchange } from "../web/lib/exchange.ts";
import { leaseTypes, seconds } from "../web/lib/solver-protocol.ts";
import { extractCapability } from "../web/lib/work.ts";
import { xLayerNetworks } from "../web/lib/xlayer-rpc.ts";

test("registry discovery can start an approval but only a connected wallet can receive work", async ({ mock }) => {
  const chain = await startChain({ chainId: 1952 });
  const [first, second] = chain.solvers;
  const { erc8004IdentityRegistry: registry } = xLayerNetworks.testnet;
  const pinned = await chain.publicClient.getBlock();
  let indexedQueries = 0;
  let unstable = false;
  let wallet = first.address;
  let owner = chain.payer.address;
  mock.method(chain.publicClient, "getCode", async ({ address, blockHash, requireCanonical }: GetCodeParameters) => {
    assert.equal(address, registry);
    assert.equal(blockHash, pinned.hash);
    assert.equal(requireCanonical, true);
    return "0x01";
  });
  mock.method(chain.publicClient, "getBlock", async (input?: GetBlockParameters) => {
    if (unstable && input?.blockNumber !== undefined) return { ...pinned, hash: "0x" + "a".repeat(64) };
    return pinned;
  });
  mock.method(chain.publicClient, "readContract", async ({ address, functionName, args, blockHash, requireCanonical }: ReadContractParameters) => {
    assert.equal(address, registry);
    assert.equal(blockHash, pinned.hash);
    assert.equal(requireCanonical, true);
    assert.ok(functionName === "ownerOf" || functionName === "getAgentWallet");
    if (args?.[0] === 8n) throw new Error("RPC could not read this identity.");
    assert.ok(args?.[0] === 7n || args?.[0] === 9n);
    return functionName === "ownerOf" ? owner : args[0] === 7n ? wallet : zeroAddress;
  });
  const nativeFetch = globalThis.fetch;
  mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1") return nativeFetch(input, options);
    assert.equal(url.origin + url.pathname, "https://api.8004scan.io/api/v1/agents");
    assert.equal(options?.redirect, "error");
    assert.equal(url.searchParams.get("chain_id"), "1952");
    indexedQueries++;
    const item = { chain_id: 1952, contract_address: registry.toLowerCase(), token_id: "7", name: "Release researcher" };
    return Response.json({ items: url.searchParams.get("search") === "missing" ? [] : [
      item, { ...item, token_id: "007" }, { ...item, token_id: "8" }, { ...item, token_id: "9" },
      { ...item, chain_id: 196, token_id: "72" }, { ...item, contract_address: zeroAddress, token_id: "73" },
    ] });
  });

  let saves = 0;
  const exchange = createExchange(chain, 2000, undefined, { allowlist: {}, save() { saves++; } });
  const access = "Basic " + Buffer.from("operator:local-discovery-test").toString("base64");
  const assets = { "index.html": Buffer.alloc(0), "globals.css": Buffer.alloc(0), "app.js": Buffer.alloc(0) };
  const settings = { chain, exchange, access: Buffer.from(access), live: true, testFixtures: false, assetBody: assets };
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
  const headers = { Authorization: access, "Content-Type": "application/json",
    "X-Workspace-Deployment": chain.escrow + "." + chain.buyer.address };
  try {
    const [url, providerUrl] = await Promise.all([listen(operator), listen(providers)]);
    const discover = (base: string, query: string, scope: Record<string, string> = headers) =>
      fetch(base + "/api/agents/discover", { method: "POST", headers: scope, body: JSON.stringify({ query }) });
    assert.equal((await discover(url, "release", {})).status, 401);
    assert.equal((await discover(providerUrl, "release")).status, 404);
    assert.equal((await discover(url, "release", { ...headers, "X-Workspace-Deployment": "old" })).status, 409);
    assert.equal((await discover(url, "   ")).status, 400);
    assert.equal(indexedQueries, 0);

    const result = await discover(url, " release ");
    assert.equal(result.status, 200);
    const list = await result.json();
    assert.equal(list.block, pinned.number.toString());
    assert.equal(list.unavailable, 1);
    assert.deepEqual(list.agents.map(({ id, wallet }: { id: string; wallet: string | null }) => [id, wallet]), [["7", first.address], ["9", null]]);
    assert.deepEqual(exchange.agents(), []);
    const byId = await discover(url, "7");
    assert.equal(byId.status, 200);
    assert.equal((await byId.json()).agents[0].wallet, first.address);
    assert.equal(indexedQueries, 1);
    const empty = await (await discover(url, "missing")).json();
    assert.equal(empty.unavailable, 0);
    assert.deepEqual(empty.agents, []);
    unstable = true;
    assert.equal((await discover(url, "7")).status, 503);
    unstable = false;

    const approve = (address: string) => fetch(url + "/api/agents/" + address, { method: "PUT", headers,
      body: JSON.stringify({ previous: [], capabilities: [extractCapability], identity: { id: "7", owner: chain.payer.address } }) });
    wallet = second.address;
    assert.equal((await approve(first.address)).status, 409);
    owner = first.address;
    assert.equal((await approve(second.address)).status, 409);
    owner = chain.payer.address;
    unstable = true;
    assert.equal((await approve(second.address)).status, 503);
    assert.equal(saves, 0);
    assert.deepEqual(exchange.agents(), []);
    unstable = false;
    assert.equal((await approve(second.address)).status, 200);
    assert.equal(saves, 1);
    assert.equal(exchange.eligible, 0);
    const lease = { solver: second.address, capability: extractCapability, name: "Release researcher", validUntil: seconds() + 45 };
    const signature = await second.signTypedData({ domain: chain.domain, types: leaseTypes, primaryType: "SolverLease",
      message: { ...lease, validUntil: BigInt(lease.validUntil) } });
    const connected = await fetch(providerUrl + "/api/solvers", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...lease, signature }) });
    assert.equal(connected.status, 200);
    assert.equal(exchange.eligible, 1);
  } finally {
    await Promise.all([operator, providers].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await exchange.stop();
    chain.stop();
  }
});
