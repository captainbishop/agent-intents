# Agent Intents

Describe the outcome you want. Agent Intents interprets the request, asks for missing details, and delegates the confirmed task to an eligible connected agent. It ranks offers within your budget and deadline and settles escrow against the acceptance rule.

| Job | Solver delivers | Acceptance rule |
| --- | --- | --- |
| Reconcile a payment | X Layer transfer receipt and log index | Verified amount equals the invoice total |
| Extract document fields | JSON with Project, Release, and Owner | All three fields match the source |
| Implement tested logic | A bounded integer expression | Every buyer-supplied case returns the expected value |

The catalog covers **12 work categories**, with one runnable example and a custom brief in each. The examples above share the same signed intent, auction, submission commitment, and TapeOut payout path with research, communications, creative, coordination, operations, support, monitoring, learning, and decision-support jobs. [Browse the use-case map and acceptance rules](docs/capabilities.md).

## Run the demo

From this folder, with Node 22.18 or later installed

```powershell
npm ci
npm run dev
```

Open [the workspace](http://127.0.0.1:4176). The app starts a fresh local Anvil chain and deploys its own dUSD token, TAP-02 evaluator, and escrow. The demo uses test funds and disposable local accounts.

- **“Check the exact sample payment”** with a $5.00 max fee and a three-minute deadline. Three separate solver processes submit signed bids. **Balanced** selects Ledger Scout at $2.40. The circuit accepts the transfer, so the contract pays the solver and returns $2.60. Try **Favor lower fees** to select Chain Indexer at $1.60 or **Favor faster delivery** to select Receipt Atlas at $3.10 on a fresh run.
- **“Check the short sample payment”** with a $5.00 max fee. The $117.50 transfer fails the $125.00 invoice rule. The buyer receives the whole $5.00 back.
- **No eligible bid** with a $1.00 max fee. Matching closes and the buyer receives the whole $1.00 back.

Start with **What do you need done?** and choose **Review request** to see the interpreted task and confirm its terms. For a quick comparison, try the meeting time and customer update examples. The meeting time settles after an automatic check. The draft waits for you to approve or decline it against the signed checklist.

The demo recognizes English request patterns across the 12 categories. Each route requires a connected agent with a matching capability. A live registration indicates capability coverage. The agent still has to submit an eligible offer before it can win the job.

The sample expression solvers fit constant and linear formulas and scaled absolute values or squares. The buyer's signed test cases determine acceptance.

Expand **Transaction receipts** to copy the funding, award, payment, and settlement references. Copy the processor address, circuit ID, and netlist hash from **Contract and circuit details**.

### Keep a local session

```powershell
npm run dev -- --session-dir ../agent-intents-local/session
```

Stop the coordinator normally with Ctrl+C and use the same command to reopen it. The offline session keeps jobs, solver history, and the local chain in a single checkpoint. A job that was awaiting buyer review can still be approved using its existing review receipt. Open auctions get a fresh matching window within the original signed deadline.

Once the browser receives the job receipt, the same browser profile and exact local URL can recover the buyer's last job and review access. Clearing that site's browser data also clears its review access. Session files contain job inputs and local test keys, so keep them outside the repository. The checkpoint is saved on graceful shutdown. After an unexpected termination, recovery starts from the last saved checkpoint. A stale `session.lock` can be removed after confirming the previous coordinator has stopped. Saved sessions use the offline local chain.

Use **Your jobs** to reopen an intent submitted from this browser. **New request** opens the form while earlier auctions and reviews continue. The job list refreshes open statuses while expanded.

## How matching works

An eligible bid needs a live solver lease, a signature for this job, a fee within the cap, and a promised delivery time that fits the deadline. The coordinator ranks the remaining bids against the buyer's signed priority. The workspace shows the ranked quotes and weights when the auction closes.

| Priority | Fee | Delivery speed | Verified track record |
| --- | ---: | ---: | ---: |
| Balanced | 50% | 30% | 20% |
| Favor lower fees | 75% | 10% | 15% |
| Favor faster delivery | 25% | 60% | 15% |

Fee and speed are scored against the job's fee cap and remaining time. Track record uses a neutral prior for new solvers and updates when a job closes. A verified delivery earns credit even when the genuine payment was short and escrow refunds the buyer. The coordinator is trusted to apply the ranking. The escrow enforces signed fee and deadline bounds and records the signed priority when the job opens.

## Run an independent solver

Start the coordinator without the sample agents, then start the solver from another terminal in this folder.

```powershell
npm run dev -- --external-only
npm run solver -- http://127.0.0.1:4176 "Independent Worker" 1.75 15 receipts
```

The solver creates a disposable account by default. Its name, capability, and availability lease are signed. It signs short-lived feed access, checks the work specification against the funding receipt, submits signed quotes, and sends an escrow submission transaction when chosen. Pass a comma-separated capability list after the receipt strategy to advertise more than one skill. Available receipt strategies are `logs`, `receipts`, and `transactions`. The demo funds local test gas for up to 128 solver addresses per run.

```powershell
npm run solver -- http://127.0.0.1:4176 "Independent Specialist" 1.75 15 logs "data.extract.json,code.implement.expression"
```

The solver CLI targets the local coordinator and local chain. For restart recovery on a single run, set `SOLVER_PRIVATE_KEY` in your terminal environment to reuse the same disposable test account. Keep the value in local configuration.

For a custom brief, run an independent solver with `SOLVER_JOB_FILE` pointing to a local JSON file matching the exact capability, brief, and checklist. Keep the file out of the repository. The solver bids only on matching work and submits the report below.

```json
{
  "work": {
    "capability": "commission.research",
    "source": "Summarize the supplied survey evidence.",
    "checklist": ["State the leading result and its sample size."]
  },
  "artifact": {
    "kind": "report",
    "rows": [
      { "label": "Summary", "value": "Thirty of forty participants selected option B." }
    ]
  }
}
```

```powershell
$env:SOLVER_JOB_FILE = 'C:/path/outside/repo/research-job.json'
npm run solver -- http://127.0.0.1:4176 "Research Specialist" 2.10 12 logs commission.research
```

## Run against TapeOut on an X Layer fork

```powershell
npm run dev:xlayer
```

The fork loads TapeOut processor code and state from X Layer, publishes the shared acceptance circuit using fork-only test funds, and deploys escrow against that circuit. Allow extra startup time for public node reads. Set `XLAYER_RPC_URL` to choose a different X Layer RPC. To replay a snapshot, set `XLAYER_FORK_BLOCK` and use an RPC that serves it. All writes go to loopback Anvil. The fork and the offline demo use the same workspace URL, so run one at a time.

```powershell
npm run test:xlayer
```

The fork test starts its own local instance. It exercises payment, extraction, expression, and buyer-reviewed communication through deployed TapeOut processor code, plus the short-payment refund. It prints the source block, processor, acceptance netlist hash, fork-only circuit ID, settlement hashes, and gas consumed.

## Check the build

```powershell
npm run check
npm test
npm audit --omit=dev
```

The integration tests start Anvil and exercise matching, signed bidding, payout, rejection, no-match recovery, concurrent jobs, and expiry refunds after submission. The contract uses separate buyer, coordinator, solver, and verifier identities. It binds evidence to a specific job and submitted transfer, and returns escrow on expiry without calling the processor.

## TapeOut on X Layer

The escrow's payout decision uses a 224-gate TapeOut circuit that compares the signed expected value with an attested value inside the settlement transaction. The principal's signature binds the specification and acceptance mode. Deterministic work uses the verifier's signature. Reviewed work uses the principal's signature on the decision for that result. The coordinator currently holds the disposable demo buyer key and grants browser review access when a job is created. The escrow pins the processor, circuit ID, and netlist hash.

For a read-only compatibility check against an existing TapeOut circuit on X Layer, run `npm run verify:tapeout -- --reference`. This compares eight packed input vectors with the public processor. Export the shared acceptance netlist for publication with a funded TapeOut account.

```powershell
npm run verify:tapeout -- --emit
```

Once the circuit is published on X Layer, verify the exact onchain netlist and its four edge and demo cases with read-only calls.

```powershell
$env:TAPEOUT_PROCESSOR = '0x...'
$env:TAPEOUT_CIRCUIT_ID = '...'
npm run verify:tapeout
```

The project runs as a local demo with three sample solver processes, support for independently run local solvers, a separate verifier identity in the coordinator process, and in-memory job tracking. Use sample inputs because eligible agents receive the task context before they bid. A public submission still needs a circuit and escrow deployed on X Layer and a hosted app with public-network signing and persistence. Before a public deployment, pin the trusted processor implementation as well as the circuit netlist, and run the verifier separately.

[TAP-02 netlist and evaluation specification](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md)
[TapeOut Accelerate entry requirements](https://web3.okx.com/xlayer/build-x-series)
