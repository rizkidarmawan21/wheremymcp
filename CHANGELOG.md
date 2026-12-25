# Changelog

## Unreleased — 0.1.0 candidate

- Accept an existing client token for chat confirmation: under Edit, the owner accepts a token issued before the mark existed, without a rotation, and can undo it. Owner only, not for management, revoked or expired clients, and only for the token version the owner saw. Audited.
- Confirm deletes in chat: an optional switch per server, off by default. A delete call then asks in the client's own dialog (Claude Code tested; only for client tokens the owner issued, so rotate older ones once or accept them under Edit). The gateway trusts the client program: anyone with the client token, or an `Elicitation` hook, can confirm without a person. See `docs/dashboard.md`.
- Client setup shows a command for Claude Code, Codex, Gemini CLI, Hermes, OpenCode and Pi, with steps to set the token without shell history, check the connection and restart; the configuration file is the second view. Cursor and other clients keep the file. The Hermes configuration now reads `MCP_WHEREMYMCP_API_KEY`, the variable its command uses; existing Hermes files keep working.
- One-click approvals: a call that needs approval appears on the Approvals page by itself, with Approve and Reject, and the agent repeats the same call without an ID. Waiting requests are kept in memory for 10 minutes, at most 10 per client and 50 in total; single credential tokens are hidden on screen, and a delete call with a hidden value must be approved by hand. New error code `approval_rejected`. The form for approving by hand stays and now names missing required arguments.
- Editing a server's URL, account, private-network exceptions or command, replacing an account's secret, or signing in again removes the unused approvals of its tools.
- Clearer errors when an edited server is activated or a tool approved before a refresh, and when a server has more than 256 tools. Saving an edit that pauses a server now says so, including when write tools need approval again. The container log now has one JSON line per request, per outbound call, per command server start and exit, and per server error, with the request id and a reason code; successful checks for waiting approvals are left out; the Coolify Compose file rotates it.
- Coolify Compose sets `HUB_SESSION_IDLE_MS` to 12 hours, so an idle owner dashboard session is no longer dropped after the 30-minute default.
- Dashboard: a Guide page and an optional tour for new owners.
- Owner login is throttled across all addresses. A browser that logged in earlier is not locked out by the throttle.
- Management: delegated requests cannot lower tool risk, add private-network exceptions, or bind a stored connection outside its pinned origin.
- Remote OAuth: changing a connection's issuer, client, resource or origin clears its stored tokens and client secret.
- GitHub repository paths reject `.` and `..` segments. Live refresh replaces the metadata of an imported tool that does not match the server.
- Two-step login setup and enabling it ask for the owner password; turning two-step login off deletes all recovery codes.
- Security fixes from the low-severity review: a password change cannot be overwritten by a request in flight, and backup, config import and backup download step-ups are rate limited. A refresh in flight no longer undoes a disable, and delegated changes recheck their authority after awaits. A delegated rotation cannot reactivate a revoked client, and a delegated profile delete that moves clients needs write scope. Failed owner step-ups return 403. A delegated server refresh rechecks its manager before it writes tools. The audit cap is fixed per owner, system, delegated management and shared bucket, gateway errors and circuit pauses are recorded under the gateway bucket, and untrusted logins hold one password slot so they cannot refuse the owner's browser. Restore warns that owner factors and provider credentials return to their backup values, with steps in the restore guide. Tool approval is refused when the reviewed fingerprint is stale, and the review reloads the list. Backups stream through encryption and restores decrypt in chunks, so a backup of a large audit log no longer needs memory in proportion to the database; new backups use format 2, and format 1 backups still restore. The tool and profile lists show hidden characters as escapes. Review screens show hidden characters, the add-server dialog leaves write tools on approval, and the audit log labels client names. Helm NetworkPolicy selectors use `matchLabels`; an override that already sets `matchLabels` must drop it. Skill sync target requirements are documented.
- Stdio servers: the owner can register a command, with encrypted environment variables, and all agents share one process. Database schema 7.
- Audit log keeps the newest 100000 rows in each bucket (owner, system, delegated management, and shared clients), up from 10000 for owner, system and management.
- New owner dashboard built with React and shadcn/ui: adding a server can enable its tools and grant the Default profile in one step, and the overview charts tool calls. Building from source now builds the dashboard too.
- Write policy per server: the owner can let write tools of a trusted server run without per-call approval. Delete tools always need approval.
- Readable tool names, `<server>__<tool>`. Existing generated names change on upgrade; clients must reload their tool list.
- Up to 8 parallel calls per server, automatic recovery after outages, and specific error codes for agents.
- Client configurations for Hermes, OpenCode and Pi.
- Built-in management tools on the same `/mcp` endpoint and per-client token, optional owner-granted Read/Write/Delete permissions, owner step-up, audited configuration operations and bulk server/profile setup. Earlier separate management connections remain compatible.
- Single-owner dashboard, encrypted credential vault, MFA and scoped client profiles.
- Remote MCP registry, tool review, routing and policy enforcement.
- Manual reviewed skill imports and preview/apply CLI sync with backups.
- Encrypted online backups and authenticated downloads, offline fresh-directory restore and recoverable key rotation.
- Versioned credential-free configuration export/import with atomic collision checks, account/risk binding and fresh discovery/approval requirements.
- Local source-build Compose stack, restricted single-replica Helm templates and CI/release workflow source.

Externally signed/public artifacts, independent security review, live provider consent, installed-client interop and cluster isolation remain release gates. This entry does not assert that an artifact was published or deployed.
