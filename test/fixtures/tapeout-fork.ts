import { encodeAbiParameters, isAddressEqual, keccak256, parseAbi, parseEventLogs, toHex, zeroAddress } from "viem";
import type { Abi, Address, Hex, TestClient, TransactionReceipt } from "viem";
import { policyInput } from "../../agent-intents-tapeout/policy.ts";
import type { buildAcceptancePolicy } from "../../agent-intents-tapeout/policy.ts";
import { prepareTapeOutPublication } from "../../agent-intents-tapeout/publication.ts";

const bem = "0x60e62Efa9405d6873C5deaBD4E6CC91c25363952";
const processor: Address = "0x3A49E01c0080FF9F99B5Df164e7ac27941836603";
const bemAbi = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const processorAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
  "function transistors() view returns (address)",
  "function eval(uint256 id, bytes inputs) view returns (bytes)",
]);
const transistorAbi = parseAbi(["function mint(uint256 id, uint256 amount)"]);

export async function installForkPolicy(
  client: Parameters<typeof prepareTapeOutPublication>[0],
  testClient: Pick<TestClient<"anvil">, "setStorageAt">,
  buyer: Address,
  policy: ReturnType<typeof buildAcceptancePolicy>,
  write: (address: Address, abi: Abi, name: string, args: readonly unknown[]) => Promise<TransactionReceipt>,
  publish: (transaction: { to: Address; data: Hex; value: bigint }) => Promise<TransactionReceipt>,
) {
  if (await client.getChainId() !== 31337) throw new Error("The TapeOut fixture requires a local Anvil fork.");
  const allowance = 100_000_000_000n;
  // Test-only funding on loopback Anvil. The X Layer BEM deployment stores balances at slot 5.
  const balanceSlot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [buyer, 5n]));
  await testClient.setStorageAt({ address: bem, index: balanceSlot, value: toHex(allowance, { size: 32 }) });
  const balance = await client.readContract({ address: bem, abi: bemAbi, functionName: "balanceOf", args: [buyer] });
  if (balance !== allowance) throw new Error("The fork fixture is incompatible with this BEM deployment.");

  const read = { address: processor, abi: processorAbi } as const;
  const transistors = await client.readContract({ ...read, functionName: "transistors" });
  await write(bem, bemAbi, "approve", [transistors, allowance]);
  await write(bem, bemAbi, "approve", [processor, allowance]);
  await write(transistors, transistorAbi, "mint", [0n, BigInt(policy.gates)]);

  // The fixture is already bound to loopback Anvil. Use the same planner against the forked processor.
  const plan = await prepareTapeOutPublication({ ...client, getChainId: async () => 196 }, processor, buyer);
  if (!plan.transaction || plan.netlistHash !== policy.hash) throw new Error("Could not prepare the fork circuit publication.");
  const { from, data, to, value } = plan.transaction;
  if (!isAddressEqual(from, buyer)) throw new Error("The publication plan specifies the wrong publisher.");
  const publication = await publish({ to, data, value: BigInt(value) });
  if (publication.status !== "success") throw new Error("The fork circuit publication reverted.");
  const minted = parseEventLogs({ abi: processorAbi, eventName: "Transfer", logs: publication.logs })
    .find((log) => isAddressEqual(log.address, processor) && isAddressEqual(log.args.from, zeroAddress)
      && isAddressEqual(log.args.to, buyer));
  if (!minted) throw new Error("The TapeOut publish receipt has no circuit mint for the test buyer.");
  const circuitId = minted.args.tokenId;
  for (const [actual, expected] of [[12500, "0x01"], [11750, "0x00"]] as const) {
    const output = await client.readContract({ ...read, functionName: "eval", args: [circuitId, policyInput(12500, actual)] });
    if (output !== expected) {
      throw new Error("Fork circuit #" + circuitId + " returned " + output + " for " + actual + ", expected " + expected);
    }
  }
  return { processor, circuitId, publication: publication.transactionHash } as const;
}
