# Owner dashboard

The dashboard is a React application in `web/`, built with Vite, Tailwind CSS and shadcn/ui components. [web/DESIGN.md](../web/DESIGN.md) describes its look. The build writes static files to `public/`, which the Fastify app serves from the same origin. Fonts and icons are bundled; the page makes no request to another host and has no analytics.

## Pages

| Page | Owner operations |
| --- | --- |
| First run and login | Claim with the local setup token; save one-time recovery codes; log in with password and, with MFA, a TOTP or recovery code; the session's CSRF token is recovered after a reload. Repeated wrong logins lock new logins for up to 5 minutes; a browser that logged in before keeps working through that lock, and a new browser may have to wait while an attack continues. |
| Overview | Remaining setup steps; calls and failures of the last 7 days; enabled tools and active clients; tool calls per day for 7, 30 or 90 days; servers, with problems first; recent events. **Stop gateway** is available on every page. |
| MCP servers | Add a server by URL or by command, optionally enabling its tools and granting them to the Default profile in the same step; enable the tools of several servers at once; write policy; refresh, edit, activate, disable and delete. |
| Tools | Search and filter; read the description, schema and fingerprint; compare a changed tool with the version that was enabled; correct its type; enable or turn off. |
| Accounts | Bearer tokens, API keys, GitHub, Google, Slack and OAuth logins for remote MCP servers; replace, revoke and delete. |
| Skills | Preview, import, review, approve and delete skill files. Installing them remains a CLI operation. |
| Agent clients | One token per agent, shown once; setup command and configuration file for Claude Code, Codex, OpenCode, Pi, Hermes and Gemini CLI, configuration file for Cursor; optional expiry; management access; replace or revoke. Earlier separate management tokens are listed below when present. See [management setup](management-mcp.md). |
| Profiles | Choose whole servers or single tools; copy; delete with a replacement for its clients. |
| Approvals | Blocked calls appear by themselves with client, server, tool, risk and arguments; approve or reject each one. A form approves a call by hand. |
| Audit log | Filter by action, result, client, resource, profile, account and time; cursor pagination. Events never contain tool arguments or results. |
| Backups | Create and download encrypted backups; export and import the credential-free configuration. |
| Security | Two-step login, password, recovery codes, emergency stop. |
| Guide | How the gateway works, the setup steps, what each page is for, common problems, and a tour of the main pages. |
| Settings | Audit retention; read-only diagnostics. |

Unsupported providers are not offered. OAuth consent remains an external provider flow, with the provider hostname and requested scopes visible before leaving the instance. Broad Google Drive scopes require `broad_scope_acknowledged` under **Other settings** and provider verification. Account names match the server's letters/digits/dot/underscore/hyphen format.

Native GitHub/Google/Slack connections expose native provider tools. A remote MCP OAuth connection instead asks for the OAuth client ID, the issuer and the MCP server URL; the dashboard derives `config.allowed_origin` from that URL. The URLs must be the exact HTTPS values expected by the remote service. BYO client secret is optional for a public OAuth client. After provider consent, register the remote MCP URL separately and select the stable remote OAuth connection. No remote server is registered automatically.

## Alerts

Settings has an Alerts card: a Telegram bot token and chat ID, a switch, Save (owner password and authenticator code), and Send test. The Overview page shows a warning when an alert could not be sent. See `docs/alerts.md`.

## Connecting a client

**Show configuration** and the token dialog show **Command** first and **Config file** second. The command steps are for bash or zsh on Linux or macOS; Windows shells are not covered. No command or file contains the token. Checked against these versions:

| Client | Command | Token variable | Checked with | Source |
| --- | --- | --- | --- | --- |
| Claude Code | `claude mcp add` | `WHEREMYMCP_TOKEN` | 2.1.358, connected to a local instance | `claude mcp add --help` |
| Codex | `codex mcp add` | `WHEREMYMCP_TOKEN` | 0.179.0, connected to a local instance | `codex mcp add --help` |
| Gemini CLI | `gemini mcp add` | `WHEREMYMCP_TOKEN` | 0.74.1, connected to a local instance | `gemini mcp add --help` |
| Hermes | `hermes mcp add` (asks questions) | `MCP_WHEREMYMCP_API_KEY` | 1.0.7, connected to a local instance | `hermes_cli/mcp_config.py` |
| OpenCode | `opencode mcp add` | `WHEREMYMCP_TOKEN` | 1.19.6, connected to a local instance | `opencode mcp add --help` |
| Pi | `pi mcp add` | `WHEREMYMCP_TOKEN` | 1.11.0, connected to a local instance | `pi mcp add --help` |
| Cursor | none | `WHEREMYMCP_TOKEN` | 2026.12.23 CLI, file not run | `cursor-agent mcp --help` |

Gemini CLI 0.74.1 writes the value of a referenced variable into `~/.gemini/settings.json` when a later `gemini mcp add` or `gemini mcp remove` runs with that variable set, whether the reference came from the command or the file. Unset `WHEREMYMCP_TOKEN` before running those; an export line in a shell profile sets it in every new shell. The dashboard says this in both the command and the config file view.

OpenCode 2.x documents different `mcp add` options; the command shown is for 1.x.

## Waiting calls

When an agent makes a call that needs approval, the page lists it within a few seconds. **Approve** allows that client to run that tool with those arguments once, within 5 minutes; the agent repeats the same call. **Reject** answers repeats with `approval_rejected` until the request expires.

- A request is dropped after 10 minutes, on a restart, on emergency stop, and when the client, its access, the tool or the server changed since the call. Replacing an account's secret or signing in again also removes its unused approvals; a token refresh does not.
- One client can hold 10 requests and the instance 50. Rejected requests count until 10 minutes after the rejection.
- Arguments over 16 KiB are not listed; approve such a call by hand.
- A single token that reads as a credential is shown as `[HIDDEN]` and the card says so. Text with spaces, paths or shell characters is never hidden, so some secrets show on your screen.
- A delete call with anything hidden has no **Approve** button: check the values and use **Approve a call by hand**.

### Confirm deletes in chat

A switch per server, under **Edit**. It is off by default, and only the signed-in owner can change it. With it on, a delete call asks you in the agent's own dialog (MCP elicitation) and also appears on the Approvals page. It does not apply to a server whose write policy is `allow`: there the tools run at once and the switch is hidden.

**The gateway trusts the client program to ask.** It cannot check that a person answered. Anyone who holds the client token can answer "accept" without you, including an agent that can run shell commands with that token (raw HTTP), and a Claude Code `Elicitation` hook can do the same. Leave the switch off for a server where that is not acceptable.

- **Accept** runs exactly that call, once. **Decline** counts as **Reject** on the Approvals page.
- **Cancel**, no answer, or a client that cannot show the dialog: nothing runs and the call waits on the Approvals page. Headless `claude -p` answers Cancel at once.
- A question is valid for 10 minutes, once, and is kept in memory, so a restart drops it.
- A call whose arguments would be partly hidden, or do not fit three rows of 32 columns (`Delete: <tool>`, then the server and the arguments as compact JSON), is approved on the Approvals page only: Claude Code 2.1.358 shows three rows of a dialog and folds the rest away. In a terminal narrower than 40 columns a row can still wrap; if the dialog says `more lines`, choose Decline.
- Only a client whose token **you** created or rotated in the dashboard is asked. Tokens a management client created or rotated, and every token issued before this release, use the Approvals page until you accept them.
- **Accept token** (under **Edit**, in the list below the switch) gives an older token the mark without a rotation. The list shows the active clients that can use this server and have no mark. Accepting covers that token on **every** server where the switch is on and the client can use it, now or later, and each row names them. Whoever holds the token can confirm a delete without you. Accept asks for confirmation first. Only the signed-in owner can accept, and not for a revoked or expired client.
- A token that a management client created or rotated cannot be accepted: its row says so, and you rotate it yourself. The gateway finds the issuer from the token's marker, or for an older token from the latest create or rotate row in the audit log. When no such row survives, the row says the origin cannot be confirmed, and accepting it trusts that you issued it.
- **Undo** under the same list removes the mark and the open questions of that client, on every server. A rotation by a management client drops the mark; a new token from you is marked again. Revoking a client makes its token useless, and its mark stays until it is undone or rotated. A restored backup does not keep acceptances.
- Clients need protocol 2026-07-28 and form elicitation. Management clients always use the Approvals page.
- A management client renaming the server, or changing the URL, account, private-network exceptions or command, replacing the account's secret, signing in again, importing or restoring turns the switch off.
- **Nobody answers:** Claude Code 2.1.358 keeps the dialog open and the call waiting. It was still waiting after 12 minutes, and no time limit of its own was seen. The gateway cannot close it: it holds no open request and cannot send anything to the client. Nothing runs, the call is on the Approvals page, and an answer after 10 minutes is refused. To bound the wait, set `MCP_TOOL_TIMEOUT` (milliseconds) for Claude Code: with `20000` the call failed after 20 seconds. That limit applies to all its MCP tool calls.
- Tested with Claude Code 2.1.358 in a terminal. The Claude phone app, claude.ai connectors and other clients are not tested.

## Request and rendering boundaries

- Fetch uses same-origin cookies. Mutations send `x-csrf-token` and a JSON body, including `{}` for payload-free Fastify actions. CSRF stays in memory and is recovered from `GET /auth/session` after reload.
- Tool metadata, imported files, errors, schemas, identities and generated snippets are rendered by React as text. No HTML injection sink is used. The MFA QR code is shown as an image.
- Passwords, TOTP setup secrets, recovery codes, tokens and approval IDs are not stored in local storage. Only the selected theme is persisted. Dialogs with a one-time secret close only through **I saved it**, which removes the value from the page.
- Config import has a read-only preview before the mutation. The server independently validates the supplied export and step-up credentials. Imported connections need reauthentication, tools need reapproval, and client credentials are not imported.
- Encrypted backup download uses an owner-authenticated POST with CSRF and password/TOTP step-up. The browser receives the encrypted `.umcp` blob; the external master key remains separate.
- Pending forms and action buttons prevent duplicate submissions. Failed forms keep their values and show a readable error. Failed data views expose a retry action. Empty views identify the next useful owner action.
- The Content-Security-Policy allows no inline scripts or style tags. `web/vite.config.ts` therefore replaces two libraries' runtime style injection with bundled or constructed stylesheets, and the browser tests fail on any policy violation.

## Accessibility

Forms use native labeled controls. Dialogs and menus trap and restore focus, and Escape closes them, except for dialogs with a one-time secret. Focus rings are visible in both themes, a skip link moves to the page content, and state labels carry meaning in text. Pages do not scroll sideways at 360 px or with 200% text; tables hide secondary columns on small screens or scroll inside their frame.

## Profiles and tool access

A profile is an allowlist shared by the agent clients assigned to it. A grant allows one tool through its specific server account and reviewed risk classification. A profile with no grants exposes no tools. Write and delete tools require a one-use approval for each call, unless the server's write policy is `allow`; then they run directly, and each direct delete is audited as `tool.run_direct`.

Use **Edit tools**, check whole servers or single tools, and choose **Save access**. Uncheck a tool to remove its grant. **Clear** removes every check; changes apply only after saving. The names that agents see are under **Technical details** of a tool, while permission controls use the original tool names and descriptions.

A custom profile can be deleted. If clients use it, the confirmation requires a replacement profile and explains the immediate permission change. Client tokens remain valid and use the replacement profile; revoked clients remain revoked. Pending approvals are cleared, and the removed profile's grants are deleted without being copied into the replacement. The built-in Default profile cannot be deleted; clearing its access blocks all tools for its clients.

## Setup without per-tool review

1. Add the accounts that your servers need.
2. Add each server with **I trust this server** on. For servers that already exist, select them under **MCP servers** and choose **Enable tools**. The batch reads each tool list again and reports every server that failed; a failed server gets no new tools.
3. **Write policy** sets how the server's calls wait. **Ask for writes and deletes** (the default) asks for both. **Ask for deletes only** runs writes at once, but a delete waits on the Approvals page only, and a chat answer never decides it. A write the owner has not reviewed still waits, so a tool that management enabled runs only after the owner marks it reviewed. Mark each destructive write tool as delete in that form. **Run everything** runs writes and deletes at once, without the Approvals page or a chat dialog, and deleted data may be gone for good. Only the owner can set either looser value.
4. Under **Agent clients**, connect an agent with the Default profile.

A tool that changes after it was enabled is paused until the owner enables the current version.

## Large servers

A server may offer at most 256 tools. When a refresh finds more, the server is refused with a message that names the limit. Reduce its toolset, then choose **Refresh tool list** from the server's menu. Many servers let you limit what they expose through their own settings, often environment variables. For a stdio server, set them as `NAME=value` lines in the command form, then choose **Enable tools**. Check that server's documentation for its variable names; WhereMyMCP does not read them.

Example: the Dokploy MCP server (`@dokploy/mcp`) offers 508 tools in full, which is over the limit. As of @dokploy/mcp 0.30.7, these variables reduce the set (check its docs for changes). Set them as `NAME=value` lines in the stdio command form:

- `DOKPLOY_TOOL_PRESET=core` gives 62 tools (project, server and application).
- `DOKPLOY_TOOL_PRESET=deploy` gives 119 tools, including compose.
- `DOKPLOY_ENABLED_TAGS=<comma-separated tags>` enables the tools with those tags.

Changing a server pauses it until you choose **Enable tools** again:

- A new command, argument or variable for a stdio server needs the owner password. The write policy goes back to approve, unless you allow direct runs in that same edit.
- A new URL, account or private address pauses the server. Changing the URL or account also resets the write policy to approve, unless you allow direct runs in that same edit.

A management client with Write scope can re-enable a paused server with `server_auto_approve`, which approves the server's current tools. It cannot set the write policy to `allow`. A server paused by a URL, account or command change is back at approve, unless the owner allowed direct runs in that same edit. A server paused only by a private address change keeps its write policy, so if it was set to `allow`, re-enabling it also restores direct runs.

Tools that a refresh finds for the first time are stored disabled and unreviewed. Enable them after you check their classification under **Tools**.

## Discovery errors

Missing, expired or rejected account authentication returns the controlled `upstream_auth_required` code with instructions to update the account. HTTP 401/403 from a remote MCP server receives the same classification. Other discovery failures explain endpoint, availability and schema checks without disclosing upstream exception text. Unexpected server errors remain generic.
