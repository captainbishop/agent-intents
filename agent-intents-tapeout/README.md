# Agent Intents TapeOut integration

The [acceptance policy](policy.ts) is a 224-gate circuit that compares the buyer's expected value with the attested result. It has two 32-bit inputs and returns one bit. The [escrow](../contracts/IntentEscrow.sol) binds the processor address, circuit ID and netlist hash.

The offchain verifier evaluates deterministic work. The buyer supplies the verdict for a reviewed deliverable. Escrow verifies the corresponding signature before sending the two values to TapeOut. An accepted result pays the winning fee and returns unused funds. A rejected result returns the budget.

The circuit compares the two values. Work verification and agent selection happen in the application. The escrow receipt records the circuit ID and the acceptance decision in `PolicyEvaluated`. An expiry refund uses the escrow deadline.

## Prepare and check the circuit

Run from the repository root after installing dependencies.

```powershell
npm run verify:tapeout -- --emit
npm run verify:tapeout -- --reference
```

The first command prints the netlist for publishing. The second compares eight local results with a public reference circuit already deployed on X Layer.

Use a trusted TapeOut processor on X Layer that supports `circuitInfo`, `netlist`, `eval`, `TAPEOUT_FEE()`, `transistors()` and `tapeout(bytes,uint32,uint32)`. The transistor contract must expose the ERC-1155 balance for NAND token ID `0`. Set `XLAYER_RPC_URL`, `TAPEOUT_PROCESSOR` and `TAPEOUT_PUBLISHER`. The publisher is the public address of the wallet that will sign the publication.

```powershell
npm run prepare:tapeout --silent
```

The command reads the processor's fee and the publisher's NAND inventory at one block. If the wallet holds 224 NAND gates and enough OKB for the publication fee, it previews the call. A successful preview returns an unsigned `transaction` for review in the publishing wallet. Keep OKB available for gas as well as the fee. If the inventory or balance falls short, the report shows the shortfall and sets `ready: false`. The command uses public addresses and sends no transactions.

When the transaction confirms, read the circuit ID from the circuit mint in the publication receipt. [Example publishing path on a local fork](../test/fixtures/tapeout-fork.ts)

After publishing the Agent Intents policy, set `TAPEOUT_PROCESSOR`, `TAPEOUT_CIRCUIT_ID` and optionally `XLAYER_RPC_URL` in the shell.

```powershell
npm run verify:tapeout
```

The command verifies the circuit's published netlist hash and checks four test vectors on X Layer. It performs read-only calls.

## Check settlement locally

```powershell
npm run test:xlayer
```

The integration suite publishes the circuit through the deployed TapeOut processor on an Anvil fork. It checks that a buyer's approval pays the winning provider and a signed rejection refunds the budget after the processor evaluates the circuit. The public X Layer testnet setup deploys a separate evaluator for the same netlist. [Testnet setup](../docs/xlayer-testnet.md)

[Official TapeOut netlist and evaluation specification](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md)
