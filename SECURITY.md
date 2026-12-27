# Security Policy

## Reporting a vulnerability

If you discover a security issue in FreeOCD, **please do not open a public
GitHub issue**. Instead, [report it privately on GitHub](https://github.com/FreeOCD/freeocd-vscode-extension/security/advisories/new).

We will acknowledge receipt within 5 business days and aim to publish a fix
within 30 days, coordinated with a CVE and Security Advisory where
appropriate.

## Threat model

FreeOCD talks to physical hardware over USB HID and exposes an MCP server
that AI agents can drive. The most relevant threats we think about are:

- **Malicious or corrupt `.hex`** — The Intel HEX parser checks record
  syntax, byte counts, and checksums. It rejects content after an EOF
  record and data extending beyond the 32-bit address space. These checks
  do not authenticate firmware — only flash firmware you trust.
- **Malicious target JSON** — Target JSON can move flash / SRAM pointers.
  We validate via a Zod schema plus the CI `validate-targets.js` script,
  and persist user-defined targets under `context.storageUri/targets/**`
  (workspaceStorage, never in the user's repo).
- **Path traversal** — All filesystem access goes through
  `vscode.workspace.fs` + `Uri.joinPath` + `RelativePattern`; we never
  `String.concat` user input onto a base path.
- **Unauthorised MCP access** — The bundled MCP server is a stdio child
  process launched exclusively by the extension (or by a user who manually
  pasted the `freeocd.setupMcp` payload into their IDE). The server has no
  network surface.
- **Untrusted workspace** — The extension declares
  `"capabilities.untrustedWorkspaces": { "supported": false }` so VS Code
  blocks activation in an untrusted workspace. Full activation, including
  flash, RTT and MCP, requires an open folder or workspace in VS Code 1.102+.
- **Native binding supply chain** — `node-hid` prebuilt binaries are
  delivered via npm. CI loads the binding from the checkout on native
  matrix legs and validates the packaged layout and binding architecture
  for all targets. The layout check does not load the packaged binding.
  VSCE also applies its packaging checks for sensitive files.

## Hardening guidance for contributors

- Never call `child_process.spawn` / `exec` with user-supplied strings.
- Never interpret arbitrary binaries as code (we read `.hex` only).
- Keep MCP tool schemas **strict** via Zod (`.strict()`) so unknown fields
  are rejected.
- Run `npm audit` on every PR; open a security advisory for any
  uncorrected high-severity finding in a transitive dependency.

## Acknowledgements

Thanks to the embedded security community and the Arm / Nordic / SEGGER
engineers whose public documentation made this project possible.
