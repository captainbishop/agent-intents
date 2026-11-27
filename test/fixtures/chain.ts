import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, createWalletClient, defineChain, http } from "viem";
import type { Abi, Address, Hex, LocalAccount } from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { buildAcceptancePolicy } from "../../agent-intents-tapeout/policy.ts";
import { escrowAbi, RevertedTransaction, tokenAbi } from "../../web/lib/contracts.ts";
import { projectRoot } from "../../web/lib/repository.ts";
import { compileContracts } from "../../scripts/lib/compile-contracts.ts";
import { installForkPolicy } from "./tapeout-fork.ts";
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

export async function startChain({ xlayerFork = false, snapshot, chainId = 31337 }: {
  xlayerFork?: boolean; snapshot?: ChainSnapshot; chainId?: number;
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
    id: chainId,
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
      const artifact = compileContracts()[name + ".sol"][name];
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
        const hash = await wallet(signer).writeContract({ address, abi, functionName, args, value }).catch((error: unknown) => {
          if (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError) {
            throw new RevertedTransaction("Transaction reverted: " + functionName, { cause: error });
          }
          throw error;
        });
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
          (address, abi, name, args) => write(buyer, address, abi, name, args),
          async (transaction) => {
            const hash = await wallet(buyer).sendTransaction(transaction);
            return publicClient.waitForTransactionReceipt({ hash });
          });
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
