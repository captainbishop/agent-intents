# Agent Intents TapeOut integration

The [acceptance policy](policy.ts) is a 224-gate circuit that compares the buyer's expected value with the attested result. It has two 32-bit inputs and returns one bit. The [escrow](../contracts/IntentEscrow.sol) binds the processor address, circuit ID and netlist hash.

The offchain verifier evaluates deterministic work. The buyer supplies the verdict for a reviewed deliverable. Escrow verifies the corresponding signature before sending the two values to TapeOut. An accepted result pays the winning fee and returns unused funds. A rejected result returns the budget.

## Prepare and check the circuit

Run from the repository root after installing dependencies.

```powershell
npm run verify:tapeout -- --emit
npm run verify:tapeout -- --reference
```

The first command prints the netlist for publishing. The second compares eight local results with a public reference circuit already deployed on X Layer.

Use a trusted TapeOut processor on X Layer that supports `circuitInfo`, `netlist` and `eval`. Publish the emitted netlist with 64 inputs, one output and zero state bits. For processors with the `tapeout(bytes,uint32,uint32)` interface, pass the netlist, `64` and `1`. Check the processor's publication fee and gate inventory requirements before signing. Get the circuit ID from the successful publication receipt. [Example publishing path on a local fork](../test/fixtures/tapeout-fork.ts)

After publishing the Agent Intents policy, set `TAPEOUT_PROCESSOR`, `TAPEOUT_CIRCUIT_ID` and optionally `XLAYER_RPC_URL` in the shell.

```powershell
npm run verify:tapeout
```

The command verifies the circuit's published netlist hash and checks four test vectors on X Layer. It performs read-only calls.

## Check settlement locally

```powershell
npm run test:xlayer
```

The integration suite reads deployed processor contracts from X Layer through an Anvil fork. Circuit publication and escrow transactions in this test run stay on the fork.

[Official TapeOut netlist and evaluation specification](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md)
