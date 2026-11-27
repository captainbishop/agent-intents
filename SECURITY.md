# Security policy

The live workspace runs on a trusted machine and listens on loopback. Store wallet keys, provider tokens, the solver allowlist and job state outside the checkout. Only the operator should have access to the workspace token.

Report suspected vulnerabilities privately to the repository maintainer. Include the affected version, impact and enough detail to reproduce the issue in a test environment. Remove secrets and personal data from the report. [Repository owner](https://github.com/captainbishop)

The repository includes local and fork-based verification. An independent audit and an end-to-end run with two live swarms have yet to be verified.
