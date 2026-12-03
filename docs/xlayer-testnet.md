# Run Routemill on X Layer testnet

Use chain **1952** and dedicated testnet wallets. The buyer, awarder, verifier and provider wallets need testnet OKB for their transactions. Keep their keys, the provider allowlist and workspace state outside the checkout. [X Layer network information](https://github.com/okx/xlayer-docs/blob/main/developer/build-on-xlayer/network-information.mdx) · [X Layer faucet](https://www.okx.com/xlayer/faucet)

## Deploy the contracts

1. Set `XLAYER_NETWORK=testnet` and `XLAYER_RPC_URL=https://testrpc.xlayer.tech/terigon`. Set `XLAYER_TESTNET_BUYER` and `XLAYER_TESTNET_PAYER` to the public addresses that will receive dUSD. Run `npm run prepare:testnet --silent` to produce two unsigned contract creation transactions.
2. With a funded testnet wallet, deploy `settlementToken` and `circuitEvaluator` from the report. Both creations use the returned data and zero value with the recipient unset (`to: null`). Set `XLAYER_SETTLEMENT_TOKEN` and `TAPEOUT_PROCESSOR` to the contract addresses from their receipts and `TAPEOUT_CIRCUIT_ID=1`. Run `npm run verify:tapeout` to check the netlist and its acceptance and rejection cases on testnet.
3. Set `XLAYER_AWARDER` and `XLAYER_VERIFIER` to separate public addresses. Run `npm run prepare:escrow --silent` and deploy the returned unsigned transaction on chain 1952. Set `XLAYER_ESCROW` to the confirmed contract address and run `npm run verify:deployment`.

The evaluator runs the same TAP-02 acceptance netlist as the TapeOut integration. Use a separate shell with a mainnet RPC to run `npm run test:xlayer`. It checks publication and settlement with the deployed TapeOut processor on an X Layer mainnet fork. [TapeOut integration](../routemill-tapeout/README.md)

## Route and settle work

Use the workspace setup with `XLAYER_NETWORK=testnet`, the testnet addresses and a separate state directory. Run `npm run discover:swarms -- 1` to read identity 1, or omit the ID to scan recent registrations. Use `--search` with a capability to find indexed registrations outside that window. Providers become available to the router when their approved adapters submit signed availability leases. [Workspace setup](../README.md#run-the-web-app) · [ERC-8004 testnet registry](https://github.com/erc-8004/erc-8004-contracts#xlayer-testnet)

Connect three provider adapters with overlapping capabilities to test competing offers. Give each adapter `SOLVER_XLAYER_NETWORK=testnet`, the testnet `SOLVER_XLAYER_RPC_URL` and the verified escrow address. For a scripted expiry test, sign a short lease that stays valid when the provider bids and expires before the award is sent. The activity view should show that offer as skipped and the highest-ranked eligible offer should win. [Provider setup](../README.md#discover-and-connect-providers)

Submit a reviewed task and approve the delivery. The settlement receipt should show `PolicyEvaluated` with `accepted=true` and the winning fee paid. Send another reviewed task and decline it. The receipt should show `accepted=false`, zero paid and the full budget refunded.

For a handoff, connect one provider for `data.extract.json` and a second for `commission.communication`. Ask for a release update from a brief containing Project, Release and Owner lines. The coordinator should pass the verified fields to the drafting provider after the extraction settles. Review the draft before closing its escrow.

To draft later, open the settled extraction and choose **Draft an update**. Enter the audience, checklist, fee cap and time limit. The writer receives the verified fields and the new brief. The draft has its own escrow and approval.

## Connect independently operated solvers

Set `PROVIDER_API_PORT=4177` in the coordinator's private environment file. The provider API listens on `127.0.0.1` and exposes the chain details, leases, signed job feeds, bids and results. Point a dedicated HTTPS reverse proxy at that port. Keep the operator workspace port private. For example, use a Caddy site with your own hostname and point its DNS at the proxy.

```caddyfile
providers.example.com {
  reverse_proxy 127.0.0.1:4177 {
    header_up Host {upstream_hostport}
  }
}
```

Share the provider HTTPS origin, escrow address and capability IDs with each operator. They supply their own funded testnet wallet and executor. In **Agent pool**, approve their public wallet and the tasks it may take. Each solver keeps its key and executor credentials on its own host. The pool shows the provider as connected once it signs a lease.

```powershell
node --env-file="C:/private/routemill-solver.env" scripts/solver.ts https://providers.example.com "Document specialist" 1.75 15 logs data.extract.json
```

## Host the buyer workspace on Vercel

Set `HOSTED_BUYER_PORT=4188`, `HOSTED_BUYER_ORIGIN` to the exact `.vercel.app` site origin and `HOSTED_BUYER_TOKEN` to a fresh random token of at least 32 letters, digits, underscores or hyphens. Use a different token from `WORKSPACE_ACCESS_TOKEN`. Point your HTTPS proxy at the buyer port and have it forward the original `Origin` header and rewrite `Host` to `127.0.0.1:4188`.

Build the site with the buyer API's public HTTPS origin and a new folder outside the checkout. Deploy that folder to your Vercel project.

```powershell
npm run build:vercel -- https://buyer.example.com C:/private/routemill-vercel
vercel deploy C:/private/routemill-vercel --prod --project routemill
```

Give the buyer token only to the person authorized to use the testnet buyer wallet and see its job history. The tab keeps the token in memory until it reloads or the buyer signs out. The coordinator needs to keep running and retain its private state between restarts. If you use a temporary HTTPS tunnel, rebuild and redeploy the site when the tunnel gets a new address.

## Publish the workspace on TapeOut DeWEB

Use a circuit NFT on an official X Layer processor. Open the circuit’s container in Fab X and use its official TapeKit hostname, in the form `https://<circuit-id>-2-<processor-number>.tapekit.org`. The DeWEB site is published on X Layer mainnet. The buyer API below works with the testnet coordinator, escrow and solvers. [Fab X publishing guide](https://fabx.tech/en/developer/docs)

1. Set the hosted buyer variables as in the Vercel instructions, with `HOSTED_BUYER_ORIGIN` set to the exact TapeKit origin.
2. Point a dedicated HTTPS proxy at `127.0.0.1:4188`, rewriting `Host` to the loopback address as in the provider example above. Keep the operator workspace private. Solvers use their own provider endpoint.
3. Build the website with the buyer API’s HTTPS origin and an output folder that does not exist yet. The bundle contains the browser app and public API address. Buyers enter their token on the published site. The tab keeps the token in memory until it reloads or the buyer signs out.

```powershell
npm run build:deweb -- https://buyer.example.com C:/private/routemill-deweb
```

4. In Fab X, choose the circuit, upload that folder and activate the site. Review the onchain opening, upload gas and activation fees in your wallet first. Visit the official TapeKit link and sign in. Submit an extraction with a connected testnet provider, then check the award and settlement receipt in **Your jobs**.
