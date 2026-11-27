import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, parseAbi } from "viem";
import type { Abi, Address, Hex, LocalAccount } from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import solc from "solc";
import { buildAcceptancePolicy } from "./policy.ts";
import { installForkPolicy } from "./tapeout-fork.ts";
export { bidTypes } from "./solver-protocol.ts";

export const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
export const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const escrowAbi = parseAbi([
  "struct Intent { address principal; bytes32 specHash; uint32 expectedValue; uint256 maxFee; uint64 deadline; uint8 selectionMode; bool buyerReview; uint256 nonce; bytes32 policyHash; }",
  "struct Bid { bytes32 intentId; address solver; uint256 fee; uint32 etaSeconds; uint64 validUntil; }",
  "function open(Intent intent, bytes signature) returns (bytes32)",
  "function usedNonces(address principal, uint256 nonce) view returns (bool)",
  "function award(Bid bid, bytes signature)",
  "function submit(bytes32 id, bytes32 resultId)",
  "function settle(bytes32 id, uint32 actualValue, bytes signature)",
  "function refund(bytes32 id)",
  "function policyHash() view returns (bytes32)",
  "event IntentOpened(bytes32 indexed id, address indexed principal, uint256 maxFee, uint8 selectionMode, bytes32 specHash, bool buyerReview)",
  "event SolverAwarded(bytes32 indexed id, address indexed solver, uint256 fee)",
  "event ResultSubmitted(bytes32 indexed id, bytes32 indexed resultId)",
  "event JobClosed(bytes32 indexed id, uint256 paid, uint256 refunded)",
  "event PolicyEvaluated(bytes32 indexed id, uint256 indexed circuitId, uint32 actualValue, bool accepted)",
]);

export const intentTypes = {
  Intent: [
    { name: "principal", type: "address" },
    { name: "specHash", type: "bytes32" }, { name: "expectedValue", type: "uint32" },
    { name: "maxFee", type: "uint256" }, { name: "deadline", type: "uint64" },
    { name: "selectionMode", type: "uint8" }, { name: "buyerReview", type: "bool" },
    { name: "nonce", type: "uint256" }, { name: "policyHash", type: "bytes32" },
  ],
} as const;
export const evidenceTypes = {
  Evidence: [
    { name: "intentId", type: "bytes32" }, { name: "resultId", type: "bytes32" },
    { name: "actualValue", type: "uint32" },
  ],
} as const;
export class RevertedTransaction extends Error {}

type Artifact = { abi: Abi; evm: { bytecode: { object: string } } };
let compilation: Record<string, Record<string, Artifact>> | undefined;

function artifacts() {
  if (compilation) return compilation;
  const files = ["DemoDollar", "LocalTapeOutProcessor", "IntentEscrow"];
  const sources = Object.fromEntries(files.map((file) => [
    file + ".sol", { content: readFileSync(join(projectRoot, "contracts", file + ".sol"), "utf8") },
  ]));
  const result = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "cancun",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  }), {
    import: (path: string) => {
      if (!path.startsWith("@openzeppelin/contracts/") || path.includes("..")) return { error: "Unknown Solidity import" };
      return { contents: readFileSync(join(projectRoot, "node_modules", path), "utf8") };
    },
  })) as { contracts: typeof compilation; errors?: { severity: string; formattedMessage: string }[] };
  const errors = result.errors?.filter((entry) => entry.severity === "error") ?? [];
  if (errors.length || !result.contracts) throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  compilation = result.contracts;
  return compilation;
}

function openPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      socket.close(() => {
        if (address && typeof address !== "string") resolve(address.port);
        else reject(new Error("Could not allocate a local chain port"));
      });
    });
  });
}

function anvilBinary() {
  if (process.env.ANVIL_PATH) return process.env.ANVIL_PATH;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const name = process.platform === "win32" ? "anvil.exe" : "anvil";
  const bundled = join(projectRoot, "node_modules", "@foundry-rs", "anvil-" + process.platform + "-" + arch, "bin", name);
  return existsSync(bundled) ? bundled : name;
}

const mnemonic = "test test test test test test test test test test test junk";

type Deployment = { processor: Address; circuitId: bigint; token: Address; escrow: Address };
export type ChainSnapshot = Deployment & { state: Hex };

export async function startChain({ xlayerFork = false, snapshot }: {
  xlayerFork?: boolean; snapshot?: ChainSnapshot;
} = {}) {
  if (xlayerFork && snapshot) throw new Error("Saved sessions use the offline local chain.");
  const upstream = process.env.XLAYER_RPC_URL ?? "https://xlayer.drpc.org";
  const requestedBlock = process.env.XLAYER_FORK_BLOCK;
  if (xlayerFork) {
    if (requestedBlock && !/^[1-9][0-9]*$/.test(requestedBlock)) throw new Error("XLAYER_FORK_BLOCK must be a block number.");
    const fetchChain = createPublicClient({ transport: http(upstream, { timeout: 10000 }) });
    if (await fetchChain.getChainId() !== 196) throw new Error("The fork source must be X Layer.");
  }
  const port = await openPort();
  const chain = defineChain({
    id: 31337,
    name: xlayerFork ? "X Layer local fork" : "Local demo chain",
    nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1:" + port] } },
  });
  const transport = http(undefined, { timeout: xlayerFork ? 25000 : 2000, retryCount: 0 });
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 50 });
  const child = spawn(anvilBinary(), [
    "--host", "127.0.0.1", "--port", String(port), "--hardfork", "cancun", "--chain-id", String(chain.id), "--silent",
    ...(xlayerFork ? ["--fork-url", upstream, ...(requestedBlock ? ["--fork-block-number", requestedBlock] : [])]
      : ["--mnemonic", mnemonic]),
  ], { detached: true, windowsHide: true, stdio: "ignore" });
  let launchError: Error | undefined;
  child.on("error", (error) => { launchError = error; });

  try {
    for (let tries = 0; ; tries++) {
      if (launchError) throw new Error("Could not start Anvil. Install dependencies or set ANVIL_PATH.", { cause: launchError });
      if (child.exitCode !== null) throw new Error("Anvil exited before the demo started");
      const id = await publicClient.getChainId().catch(() => null);
      if (id === chain.id) break;
      if (tries === (xlayerFork ? 149 : 49)) throw new Error("Local chain did not become available");
      await wait(100);
    }

    const forkBlock = xlayerFork ? await publicClient.getBlockNumber() : undefined;
    const account = (addressIndex: number) => xlayerFork
      ? privateKeyToAccount(generatePrivateKey())
      : mnemonicToAccount(mnemonic, { addressIndex });
    const buyer = account(0);
    const coordinator = account(1);
    const verifier = account(2);
    const payer = account(3);
    const solvers = [account(4), account(5)];
    const wallet = (signer: LocalAccount) => createWalletClient({ account: signer, chain, transport });
    const policy = buildAcceptancePolicy();
    const deploy = async (name: string, args: readonly unknown[]) => {
      const artifact = artifacts()[name + ".sol"][name];
      const hash = await wallet(buyer).deployContract({
        abi: artifact.abi, bytecode: ("0x" + artifact.evm.bytecode.object) as Hex, args,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("Deployment failed: " + name);
      return receipt.contractAddress;
    };
    // Signer nonces are shared when multiple demo jobs run concurrently.
    let transactionQueue = Promise.resolve();
    function write(signer: LocalAccount, address: Address, abi: Abi, functionName: string, args: readonly unknown[], value?: bigint) {
      const next = transactionQueue.then(async () => {
        const hash = await wallet(signer).writeContract({ address, abi, functionName, args, value });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new RevertedTransaction("Transaction reverted: " + functionName);
        return receipt;
      });
      transactionQueue = next.then(() => {}, () => {});
      return next;
    }

    const testClient = createTestClient({ chain, transport, mode: "anvil" });
    let fixture: { processor: Address; circuitId: bigint; publication?: Hex };
    let token: Address;
    let escrow: Address;
    if (snapshot) {
      await testClient.loadState({ state: snapshot.state });
      fixture = { processor: snapshot.processor, circuitId: snapshot.circuitId };
      ({ token, escrow } = snapshot);
    } else {
      if (xlayerFork) {
        for (const signer of [buyer, coordinator, verifier, payer, ...solvers]) {
          await testClient.setBalance({ address: signer.address, value: 10n ** 19n });
        }
        fixture = await installForkPolicy(publicClient, testClient, buyer.address, policy,
          (address, abi, name, args, value) => write(buyer, address, abi, name, args, value));
      } else {
        fixture = { processor: await deploy("LocalTapeOutProcessor", [policy.netlist]), circuitId: 1n };
      }
      token = await deploy("DemoDollar", [buyer.address, payer.address]);
      escrow = await deploy("IntentEscrow", [
        token, coordinator.address, verifier.address, fixture.processor, fixture.circuitId, policy.hash,
      ]);
    }
    const domain = { name: "AgentIntents", version: "1", chainId: chain.id, verifyingContract: escrow };
    const policyHash = await publicClient.readContract({ abi: escrowAbi, address: escrow, functionName: "policyHash" });

    return {
      publicClient, buyer, coordinator, verifier, payer, solvers, domain, escrow, token, ...fixture, policy, policyHash,
      tokenAbi, write, stop: () => child.kill(), processorSource: xlayerFork ? "xlayer-fork" : "local",
      rpcUrl: chain.rpcUrls.default.http[0], forkBlock,
      async snapshot(): Promise<ChainSnapshot> {
        await transactionQueue;
        return { escrow, token, processor: fixture.processor, circuitId: fixture.circuitId, state: await testClient.dumpState() };
      },
      async fundSolver(address: Address) {
        if (await publicClient.getBalance({ address }) < 10n ** 17n) {
          await testClient.setBalance({ address, value: 10n ** 18n });
        }
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}
