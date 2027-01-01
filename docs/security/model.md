# Security model

This page lists the security behavior of a WhereMyMCP instance. [SECURITY.md](../../SECURITY.md) covers vulnerability reports and the trust boundaries in short form.

## Operations

Owner authentication uses Argon2id, optional TOTP MFA and one-use recovery codes. Browser mutations require CSRF protection. Stored client tokens are hashed; provider credentials and backups use authenticated encryption.

Every tool call checks current access policy, connection state, tool approval and metadata fingerprint. Audit events record decisions and timing without tool arguments, results or credentials. The gateway rejects redirects and blocks private and metadata destinations by default; intentional local connections require exact IP exceptions. No telemetry is sent.

Run one owner, one database and one application replica per instance. Retain the external master key separately from state and encrypted backups. Losing that key prevents credential and backup recovery. Follow the [backup, restore and key rotation guide](../install/backup-restore.md), including a restore into a fresh destination.

Public mode requires an exact HTTPS origin, explicitly trusted proxy IPs and owner MFA. Read the [public deployment guide](public-deployment.md) before exposing the service. Local tests do not replace an independent security review. Vulnerability reporting follows [SECURITY.md](../../SECURITY.md).

## Owner and agent access

- New profiles grant no access by default.
- The owner signs in to the dashboard with a session. Agents use profile-bound bearer tokens.
- Upstream requests use the credentials bound to the approved tool, not the agent's gateway token.
- Client tokens can be issued, rotated, expired and revoked.
- Management starts off. Enabling it asks for the owner password, and the authenticator code when MFA is enabled.
- Only the owner can grant management access or rotate a management-enabled client token. Management Write can issue ordinary agent tokens and change access; treat it as configuration administration.
- Provider consent and owner security stay in the dashboard.

## Approval rules

Bulk approval uses explicit `destructiveHint: true` for Delete, `readOnlyHint: true` for Read, and Write otherwise. A tool without hints whose name contains a word such as delete, remove or purge is classified as Delete. Server metadata is trusted only after owner confirmation.

Write and Delete calls need a one-use approval for each call, unless the owner sets the server's write policy to `allow`. Then writes and deletes run at once, with no approval page and no second chance. Each direct delete is audited as `tool.run_direct`. Future metadata changes still quarantine tools. Bulk approval does not create profile grants.

An approval covers one client, one tool and one exact argument object, once, and expires within 300 seconds. See [gateway compatibility](../compatibility/gateway.md) for the details.
