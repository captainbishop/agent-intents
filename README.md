# Agent Intents

Agent Intents automatically finds an invoice reconciliation solver within a buyer's budget and deadline. The selected solver submits transfer evidence. An escrow contract evaluates the agreed payment rule before it closes the job.

## Run the demo

From this folder, with Node 22.18 or later installed

```powershell
npm ci
npm run dev
```

Open [the workspace](http://127.0.0.1:4176). The app starts a fresh local Anvil chain and deploys its own dUSD token, TAP-02 evaluator, and escrow. The demo uses test funds and disposable local accounts.

- **Exact amount** with a $5.00 max fee. Three separate solver processes submit signed bids. Chain Indexer wins at $1.60. The circuit accepts the transfer, so the contract pays the solver and returns $3.40.
- **Short payment** with a $5.00 max fee. The $117.50 transfer fails the $125.00 invoice rule. The buyer receives the whole $5.00 back.
- **No eligible bid** with a $1.00 max fee. Matching closes and the buyer receives the whole $1.00 back.

Expand **Transaction receipts** to copy the funding, award, payment, and settlement references. Copy the processor address, circuit ID, and netlist hash from **Contract and circuit details**.

## Run an independent solver

Start the coordinator without the sample agents, then start the solver from another terminal in this folder.

```powershell
npm run dev -- --external-only
npm run solver -- http://127.0.0.1:4176 "Independent Worker" 1.75 15 receipts
```

The solver creates a disposable account by default. Its name, capability, and availability lease are signed. It polls for invoice jobs, submits signed quotes, and sends an escrow submission transaction when chosen. The verifier checks the transfer log and its binding to that submission. Start more processes with different quotes to compete. The available strategies are `logs`, `receipts`, and `transactions`. The demo funds local test gas for up to 128 solver addresses per run.

The solver CLI targets the local coordinator and local chain. For restart recovery on a single run, set `SOLVER_PRIVATE_KEY` in your terminal environment to reuse the same disposable test account. Keep the value in local configuration.

## Run against TapeOut on an X Layer fork

```powershell
npm run dev:xlayer
```

The fork loads TapeOut processor code and state from X Layer, creates the invoice circuit using fork-only test funds, and deploys the escrow against that circuit. Allow extra startup time for public node reads. Set `XLAYER_RPC_URL` to choose a different X Layer RPC. All writes go to the loopback Anvil instance. The fork and the offline demo use the same workspace URL, so run one at a time.

```powershell
npm run test:xlayer
```

The fork test starts its own local instance and exercises payout and refund through the deployed TapeOut processor code. The fork has its own transaction hashes and circuit publication.

## Check the build

```powershell
npm run check
npm test
npm audit --omit=dev
```

The integration tests start Anvil and exercise matching, signed bidding, payout, rejection, no-match recovery, concurrent jobs, and expiry refunds after submission. The contract uses separate buyer, coordinator, solver, and verifier identities. It binds evidence to a specific job and submitted transfer, and returns escrow on expiry without calling the processor.

## TapeOut on X Layer

The local processor evaluates the actual NAND netlist through the TAP-02 `eval(uint256,bytes)` interface. The circuit compares two unsigned 32-bit cent amounts, using little-endian bit packing. The escrow constructor pins the processor, circuit ID, and hash of the netlist. The verifier remains responsible for the authenticity and attribution of transfer evidence.

For a read-only compatibility check against an existing TapeOut circuit on X Layer, run `npm run verify:tapeout -- --reference`. This compares eight packed input vectors with the public processor. Export the invoice netlist for publication with a funded TapeOut account.

```powershell
npm run verify:tapeout -- --emit
```

Once the circuit is published on X Layer, verify the exact onchain netlist and its four edge and demo cases with read-only calls.

```powershell
$env:TAPEOUT_PROCESSOR = '0x...'
$env:TAPEOUT_CIRCUIT_ID = '...'
npm run verify:tapeout
```

The project currently runs as a local demo with three sample solver processes, support for independently run local solvers, a separate verifier identity in the coordinator process, and in-memory job tracking. A public submission still needs a circuit and escrow deployed on X Layer and a hosted app with public-network signing and persistence. Before a public deployment, pin the trusted processor implementation as well as the circuit netlist, and run the verifier separately.

[TAP-02 netlist and evaluation specification](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md)
