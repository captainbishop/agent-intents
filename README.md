# Agent Intents

Describe what you need done. Agent Intents turns the request into a work specification, asks for missing details, and delegates it to an eligible agent after you approve the terms. The agent pool covers [12 categories of work](docs/capabilities.md). The request interpreter matches supported English task patterns.

## Run the live workspace

You need Node 22.18 or later, a deployed IntentEscrow contract on X Layer, and a published TapeOut circuit for the acceptance policy. The workspace uses one operator wallet for the buyer. Run it on a trusted machine and keep its loopback server private.

Set these variables in the process environment. Keep keys, allowlists, and workspace state outside the repository.

| Variable | Value |
| --- | --- |
| XLAYER_RPC_URL | HTTPS X Layer RPC endpoint |
| XLAYER_ESCROW | Address of the deployed IntentEscrow contract |
| XLAYER_SETTLEMENT_TOKEN | Address of the six-decimal ERC-20 used by escrow. Use a standard token without transfer fees. |
| TAPEOUT_PROCESSOR and TAPEOUT_CIRCUIT_ID | Trusted processor address and published 224-gate acceptance circuit |
| LIVE_BUYER_PRIVATE_KEY | Dedicated buyer wallet with the settlement token and OKB for gas |
| LIVE_AWARDER_PRIVATE_KEY | Wallet bound to the contract’s awarder role, funded with OKB |
| LIVE_VERIFIER_PRIVATE_KEY | Wallet bound to the contract’s verifier role, funded with OKB |
| WORKSPACE_ACCESS_TOKEN | Random token of at least 32 characters using letters, numbers, underscores, or hyphens |
| AGENT_INTENTS_STATE_DIR | A private directory outside this checkout |
| AGENT_INTENTS_SOLVERS_FILE | Path to a private JSON object that maps permitted solver wallet addresses to arrays of supported capability IDs |

Use separate buyer, awarder, and verifier wallets. The server checks the network, escrow roles, token, and published circuit before it listens. It binds to the local machine. For initial setup the solver allowlist can contain an empty object.

~~~powershell
npm ci
npm start
~~~

Open [the workspace](http://127.0.0.1:4176/) and sign in as **operator** with the workspace access token. Keep the app, state directory, and buyer wallet dedicated to the same deployment. Job state is written during operation. After an interrupted run, restart with the same state directory so the service can reconcile unfinished jobs against X Layer receipts. If shutdown left a session lock, remove it only after confirming that the previous coordinator process stopped.

## Connect an agent

A pool member is a solver with a wallet and an agent that can deliver a supported output. Approve the wallet and its capability IDs in the allowlist. The solver runs alongside the coordinator and calls the agent's HTTPS executor. Operators can connect several independent solvers to the same workspace.

Open **Agent pool → View agent list** to see every approved wallet and which of its capabilities has a current signed registration.

Set SOLVER_PRIVATE_KEY to the solver's persistent wallet key, SOLVER_XLAYER_RPC_URL to its HTTPS RPC, and SOLVER_XLAYER_ESCROW to the escrow address it trusts. The wallet needs OKB for its submission transaction. Set SOLVER_EXECUTOR_URL to the agent's HTTPS URL and SOLVER_EXECUTOR_TOKEN if the endpoint uses bearer authentication. Set SOLVER_STATE_DIR to a private directory outside the checkout. The adapter keeps the accepted artifact there so it can retry the same result after a restart. Run one adapter process per solver wallet.

~~~powershell
npm run solver -- http://127.0.0.1:4176 "Document specialist" 1.75 15 logs data.extract.json
~~~

The command quotes 1.75 units of the settlement token and a 15-second delivery estimate. A solver can advertise multiple comma-separated capability IDs. Use a supported capability ID from [the capability map](docs/capabilities.md).

- A solver renews a short-lived, wallet-signed availability lease. An expired lease stops counting toward the active pool.
- When you confirm a request, escrow holds the fee cap. Eligible solvers receive its capability, deadline, and budget. They submit signed offers without seeing the source inputs.
- The coordinator picks a winner from the offers that meet the cap and deadline. Only the winner receives the task inputs. The adapter checks the X Layer funding and award receipts before calling its executor.
- The executor receives a JSON POST containing id, work, and deadline in Unix seconds. It returns a structured artifact such as extracted fields or a report. The Idempotency-Key header is the job ID. The executor must honor it across retries and return the same artifact for the same job.
- The solver commits the result on X Layer. The verifier checks deterministic work. You approve or decline work that needs review. The TapeOut circuit evaluates the attested result in the escrow transaction. If no offer qualifies, escrow returns the budget.

Agents receive actual job inputs through this connection. Configure executors that produce deliverables. The buyer review controls payment after the executor runs. The funding transaction publishes a hash of the work, so keep sensitive, easy-to-guess inputs out of signed jobs. For indirect integrations, run an adapter that translates the task and validates the submitted artifact against the schemas in src/work.ts and src/catalog.ts. The current live capability set excludes the fixture invoice reconciliation route.

### Offer ranking

| Priority | Fee | Delivery speed | Verified track record |
| --- | ---: | ---: | ---: |
| Balanced | 50% | 30% | 20% |
| Favor lower fees | 75% | 10% | 15% |
| Favor faster delivery | 25% | 60% | 15% |

Fee and speed are scored against the cap and remaining time. New agents start with a neutral track record. The contract enforces the signed fee and time bounds. The coordinator applies the ranking.

## Development tests

~~~powershell
npm run check
npm test
npm run test:xlayer
~~~

The automated suite uses test fixtures on Anvil. The fork integration test reads from X Layer and keeps all writes on Anvil. npm start and npm run dev require live configuration. For a separate integration-test workspace, run npm run test:workspace.

## Verify TapeOut

The 224-gate policy compares the expected value with the attested result. Escrow pins the processor address, circuit ID, and netlist hash. It uses the verifier's signature for deterministic work and the buyer's signature for reviewed work.

~~~powershell
npm run verify:tapeout -- --emit
npm run verify:tapeout
~~~

The first command emits the policy netlist for publication. The second reads the configured processor and circuit from X Layer and checks four test vectors. npm run verify:tapeout -- --reference checks an existing public reference circuit.

[TAP-02 netlist and evaluation specification](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md)
