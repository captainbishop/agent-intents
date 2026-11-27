# Contributing

Use Node.js 22.18 or newer and npm. Install the root tooling and the web dependencies, then run the contract and workspace checks.

```powershell
npm ci
npm --prefix web ci
npm run compile
npm run check
npm test
```

Use `npm run test:workspace` for the local test workspace. The [README](README.md) describes the live provider and chain configuration.

Keep changes focused. Put Solidity in `contracts/`, HTTP and UI code in `web/app/`, shared application logic in `web/lib/`, and provider tooling in `scripts/`. Include the commands and outcomes you verified when opening a pull request.

Keep credentials, allowlists, working notes and exported evidence outside the checkout. For an ordinary bug, describe the expected behavior, the actual behavior and the steps that reach it. Send security reports privately. [Security policy](SECURITY.md)
