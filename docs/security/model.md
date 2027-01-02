# Security model

This page lists the security behavior of a WhereMyMCP instance. [SECURITY.md](../../SECURITY.md) covers vulnerability reports and the trust boundaries in short form.

## Operations

Owner authentication uses Argon2id, optional TOTP MFA and one-use recovery codes. Browser mutations require CSRF protection. Stored client tokens are hashed; provider credentials and backups use authenticated encryption.

Every tool call checks current access policy, connection state, tool approval and metadata fingerprint. Audit events record decisions and timing without tool arguments, results or credentials. The gateway rejects redirects. Metadata addresses are always blocked, even with an exception. Other private destinations are blocked by default; intentional local connections require exact IP exceptions. No telemetry is sent.

Run one owner, one database and one application replica per instance. Retain the external master key separately from state and encrypted backups. Losing that key prevents credential and backup recovery. Follow the [backup, restore and key rotation guide](../install/backup-restore.md), including a restore into a fresh destination.

Public mode requires an exact HTTPS origin, explicitly trusted proxy IPs and owner MFA. Read the [public deployment guide](public-deployment.md) before exposing the service. Local tests do not replace an independent security review. Vulnerability reporting follows [SECURITY.md](../../SECURITY.md).

## Owner and agent access

- New profiles grant no access by default.
- The owner signs in to the dashboard with a session. Agents use profile-bound bearer tokens.
- Upstream requests use the credentials bound to the approved tool, not the agent's gateway token.
- Client tokens can be issued, rotated, expired and revoked.
- An agent client can have an allowed address list: IPv4 or IPv6 addresses and CIDR ranges. Empty means any address. The gateway checks the address of the request on `/mcp` and on `/mcp/manage`, and refuses a token used from another address with the same 401 as a bad token. Only the owner sees or edits the list, with the password and authenticator code. The dashboard keeps the addresses that used a token, with first and last times. A refusal is audited as `client.ip_refused`, at most once per client in ten minutes. A list cannot be /0 or overlap a trusted proxy address or range, including an IPv6 range that covers the IPv4-mapped form of a trusted proxy. An IPv6 range never matches an IPv4 address, and the reverse. Older management tokens have the same list, edited from their section of the clients page. A management client that creates a client gives it its own list; a rotation keeps the target's list, or takes the manager's when the target has none.
  Limit: the address is taken from the connection, or from forwarding headers sent by a trusted proxy. A device inside the private network that can reach the gateway port directly can send a forwarded address and pass the check. A device in the trusted range that sends its requests through the proxy can matter too, if the proxy appends a forwarded address rather than overwriting it (not verified here). The list stops use of a stolen token from outside that network; it does not stop a device inside it. Keep the gateway port reachable only through the reverse proxy to close that case.
  Rollback: a release without this check ignores the lists, so a client then accepts any address again.
- Management starts off. Enabling it asks for the owner password, and the authenticator code when MFA is enabled.
- Management calls that create or rotate a client, revoke a client, delete a server or delete a profile wait for owner approval on the Approvals page. The approval covers one exact call from one client. A thief who holds the token can consume an approval the real agent asked for; only ending the client (revoke or rotate) removes it. Emergency stop makes management read-only, also for calls already in progress, and it clears pending and approved management requests.
- A server whose endpoint or account management changed gets no grants from management until the owner grants it again. The owner confirms this on the profile, with the box ticked. A save that includes such a server's tools without the confirmation is refused (409), so an older page grants nothing for it and does not clear the mark.
- Left unasked by D-019 option B: management can still add a look-alike server (a new name and URL) and grant its tools. The owner sees it only in the server list and the audit log. Approval of a server creation is not covered by this release.
- Only the owner can grant management access or rotate a management-enabled client token. Management Write can issue ordinary agent tokens, change access and re-enable a paused server's current tools (`server_auto_approve`). It cannot set a server's write policy to `allow`. Treat it as configuration administration.
- Provider consent and owner security stay in the dashboard.
- Optional Telegram alerts (off by default) tell the owner about client, policy and delete events. The bot token and chat ID are sealed, never returned and never exported; management cannot read or change them. Alerts are the only outbound traffic besides server calls; see `docs/alerts.md`.

## Approval rules

Bulk approval uses explicit `destructiveHint: true` for Delete, `readOnlyHint: true` for Read, and Write otherwise. A tool without hints whose name contains a word such as delete, remove or purge is classified as Delete. Server metadata is trusted only after owner confirmation.

The risk class comes from the upstream server's own hints, not from a review of what the tool does. A tool marked `readOnlyHint: true` is classified as Read and runs without approval, whatever its name, unless it also sets `destructiveHint: true`. That hint is checked first and makes the tool Delete. Enable tools in bulk only on servers you trust.

Write and Delete calls need a one-use approval for each call, unless the owner sets the server's write policy to `deletes_only` or `allow`. Under `allow` writes and deletes run at once, with no approval page and no second chance. Under `deletes_only` writes run at once only when the owner reviewed the tool at its current metadata, and deletes always wait on the Approvals page; a chat answer never counts there. Each direct delete is audited as `tool.run_direct`. Future metadata changes still quarantine tools. Bulk approval does not create profile grants.

With [confirm deletes in chat](../dashboard.md#confirm-deletes-in-chat) on, a delete asks in the client's own dialog. It is optional, off by default, and only the owner can turn it on. The gateway cannot check that a person answered. Anyone who holds the client token can answer `accept`, including the agent itself. Leave it off unless you trust the client program.

An approval covers one client, one tool and one exact argument object, once, and expires within 300 seconds. See [gateway compatibility](../compatibility/gateway.md) for the details.
