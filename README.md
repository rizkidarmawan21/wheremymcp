# WhereMyMCP

A self-hosted MCP gateway for your tools, accounts and agent clients.

Connect remote MCP servers and servers that run as a local command, approve trusted servers in bulk, and choose what each agent can use. WhereMyMCP keeps provider credentials on your instance and issues separate, revocable tokens for your clients. One owner manages access through the dashboard.

Development release. Review the [current limitations](#current-limitations) before deployment.

![WhereMyMCP overview with tool calls per day, enabled tools, active clients and the list of servers](assets/dashboard-preview.png)

*Dashboard preview from an isolated test instance.*

[Quick start](#quick-start) · [Connect an agent](#connect-an-agent) · [Documentation](#documentation) · [Development](#development)

## Features

| Capability | What you control |
| --- | --- |
| MCP gateway | Register Streamable HTTP servers and stdio commands, and discover their tools through one `/mcp` endpoint. |
| Tool approval | Enable the current tools of selected trusted servers in bulk, or review them one by one. Metadata changes quarantine affected tools until explicitly approved again. |
| Profiles and clients | Select whole MCP servers or all available tools for a profile. Exact tools and account bindings stay enforced. Issue, rotate, expire or revoke client tokens. |
| Multiple accounts | Keep account connections under distinct aliases and stable IDs, with encrypted provider credentials. |
| Write policy | Let write and delete tools of a trusted server run directly, or require approval for each call. Running directly includes deletes, with no second chance. |
| Approvals | Approve or reject a blocked call with one click; each approval covers one client, one tool and one exact argument object, once. |
| Management MCP | Optionally enable Read/Write/Delete administration on a client token. The same `/mcp` connection serves provider and management tools. |
| Owner dashboard | Manage connections, servers, grants, clients, skills, MFA, audit events and backups. |
| Backup and portability | Create and download encrypted backups, restore offline, and preview credential-free configuration imports. |
| Reviewed skills | Preview imported files, approve them, and explicitly plan/apply file sync through the CLI. |

Bulk approval uses explicit `destructiveHint: true` for Delete, `readOnlyHint: true` for Read, and Write otherwise. A tool without hints whose name contains a word such as delete, remove or purge is classified as Delete. Server metadata is trusted only after owner confirmation. Delete calls always require one-use approval. Write calls require it too, unless the owner sets the server's write policy to allow; future metadata changes still quarantine tools. Bulk approval does not create profile grants.

New profiles grant no access by default. The owner signs in with a dashboard session; agents use profile-bound bearer tokens. Upstream requests use the credentials bound to the approved tool, rather than the agent's gateway token.

## How it works

```mermaid
flowchart LR
    Agents[Agent clients] -->|Client token| Gateway[WhereMyMCP /mcp]
    Owner[Owner dashboard] -->|Review, grants and approvals| Gateway
    Gateway --> Remote[Remote HTTP MCP servers]
    Gateway --> Providers[Native provider adapters]
    Gateway --- Store[SQLite state and encrypted credentials]
```

## Quick start

### 1. Start the instance

Install Docker Engine with Docker Compose. From the repository root:

```sh
docker compose build init
docker compose up -d
docker compose ps
curl --fail http://127.0.0.1:8080/health/ready
```

The `init` service builds the shared image and prepares persistent state and secret volumes. The `hub` service starts after initialization. Port 8080 binds to `127.0.0.1` by default.

### 2. Claim the owner account

Open **[http://127.0.0.1:8080](http://127.0.0.1:8080)**. Read the one-time setup token in your terminal:

```sh
docker compose exec hub cat /secrets/bootstrap.token
```

Enter the token within 30 minutes and create the owner account. Passwords require at least eight characters, including lowercase, uppercase, a number and a symbol. Save the recovery codes when they appear; they are shown once.

Log in and enable authenticator MFA under **Security**. Owner claim closes bootstrap setup. For an expired setup token or a source installation, follow the [installation guide](docs/install/README.md).

### 3. Configure your first client

1. If your server needs a credential, add it under **Accounts**.
2. Under **MCP servers**, choose **Add server** and enter its URL. Leave **I trust this server** on to enable its current tools, and **Give the Default profile access** on to let agents use them.
3. To limit which tools agents get, open **Profiles** and choose **Edit tools**. To correct how a tool is classified, use **Tools**.
4. Under **Agent clients**, choose **Connect an agent**. Save the token when it appears, and follow the steps shown under it.
5. The steps set the token in the client's environment, add the gateway with the client's own command where it has one, and check the connection to `/mcp`.

Write and delete calls need approval under **Approvals**, unless the server lets its tools run directly (write policy `allow`); then deletes run at once too. A blocked call appears there by itself: approve it, then ask the agent to repeat the same call. See [gateway compatibility](docs/compatibility/gateway.md) for protocol details and limits.

## Connect an agent

The default gateway endpoint is `http://127.0.0.1:8080/mcp`.

These commands are for bash or zsh on Linux or macOS; Windows shells are not covered. Set the token first. `read -rs` shows nothing and keeps the token out of the shell history:

```sh
read -rs WHEREMYMCP_TOKEN && export WHEREMYMCP_TOKEN
```

Then add the gateway from the same shell. The single quotes make the client store the variable name, not the token.

```sh
# Claude Code
claude mcp add --transport http --scope user wheremymcp http://127.0.0.1:8080/mcp --header 'Authorization: Bearer ${WHEREMYMCP_TOKEN}'
# Codex
codex mcp add wheremymcp --url http://127.0.0.1:8080/mcp --bearer-token-env-var WHEREMYMCP_TOKEN
```

The dashboard shows the command for your gateway address, and also has commands for Gemini CLI, Hermes, OpenCode and Pi. Cursor has no command for adding a server, so it uses the configuration file.

For Codex, the configuration file alternative is this in `~/.codex/config.toml`:

```toml
[mcp_servers.wheremymcp]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "WHEREMYMCP_TOKEN"
```

Set `WHEREMYMCP_TOKEN` in the environment used to launch the client, using the token shown at creation or rotation. Keep the credential out of committed configuration files.

The dashboard also generates configurations for Claude Code, Cursor, Gemini, Hermes, OpenCode and Pi, plus transport guidance for other clients. Installed client versions still need their own compatibility check; a generated command or config alone does not prove interoperability. The [compatibility report](docs/compatibility/gateway.md) records the official SDK transports exercised locally.

## Manage WhereMyMCP through MCP

Keep the same `/mcp` URL and client token used for provider tools. In **Agent clients**, choose **Management access** from the actions of the client you want to authorize, or set it while connecting an agent. Management starts off. Choose **View settings**, **View and change settings** or **Full control**. Confirm your owner password and authenticator code when MFA is enabled.

```toml
[mcp_servers.wheremymcp]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "WHEREMYMCP_TOKEN"
```

Existing client configuration needs no new token, URL or second MCP entry when you enable management access. Reload the client's MCP connection to refresh its tools. **Show configuration** generates the format for each supported client. Provider tools remain controlled by the client's profile; built-in `wheremymcp_manage_*` tools follow its management permissions.

Example request: “Register this MCP server, approve its current tools, and give Default access to that server.” Management Write can issue ordinary agent tokens and change access; treat it as configuration administration. Only the owner can grant management access or rotate a management-enabled client token. Provider consent and owner security stay in the dashboard. Earlier separate `/mcp/manage` connections remain compatible. See [Management MCP](docs/management-mcp.md) for scopes, tools and migration.

## Connections and integrations

- Remote MCP endpoints can use bearer-token, API-key or remote OAuth connections.
- Native GitHub tools cover repositories, issues, file reads, issue creation and comments.
- Native Google tools cover Calendar and Drive operations within the configured app's granted scopes.
- Native Slack tools cover conversations, channel history and messages within the configured app's permissions.

OAuth integrations use your own provider app configuration. Consent, app verification, provider scopes and quotas still apply. See [Connections and integrations](docs/integrations.md). Live provider consent has not been verified by the local fixture tests.

## Security and operations

Owner authentication uses Argon2id, optional TOTP MFA and one-use recovery codes. Browser mutations require CSRF protection. Stored client tokens are hashed; provider credentials and backups use authenticated encryption.

Every tool call checks current access policy, connection state, tool approval and metadata fingerprint. Audit events record decisions and timing without tool arguments, results or credentials. The gateway rejects redirects and blocks private and metadata destinations by default; intentional local connections require exact IP exceptions. No telemetry is sent.

Run one owner, one database and one application replica per instance. Retain the external master key separately from state and encrypted backups. Losing that key prevents credential and backup recovery. Follow the [backup, restore and key rotation guide](docs/install/backup-restore.md), including a restore into a fresh destination.

Public mode requires an exact HTTPS origin, explicitly trusted proxy IPs and owner MFA. Read the [public deployment guide](docs/security/public-deployment.md) before exposing the service. Local tests do not replace an independent security review. Vulnerability reporting follows [SECURITY.md](SECURITY.md).

### Updating an initialized Docker instance

Check out the revision you intend to run and retain a backup plus the external master key. Then:

```sh
docker compose build init
docker compose up -d --no-deps --wait --wait-timeout 30 hub
curl --fail http://127.0.0.1:8080/health/ready
```

Both services use the image built by `init`. `--no-deps` replaces the application without rerunning initialization against an active database. Named volumes retain state and secrets.

`docker compose down` retains named volumes. Adding `-v` deletes them, including the database and master key.

Existing installations created under the former UnifyMCP name must retain their Compose project and volumes. See [rename compatibility](docs/rename-compatibility.md) before changing deployment identifiers. Existing client tokens and encrypted backups remain supported.

## Current limitations

- Single owner and single replica. There is no multi-tenant or hosted control plane.
- Agents connect through Streamable HTTP. Resources, prompts, legacy HTTP+SSE transport and resumable sessions are not implemented.
- Stdio servers run with the rights of the gateway process, without a sandbox. The default container image has no `npx` or `uvx`. See [stdio servers](docs/integrations.md#stdio-servers).
- Shell hooks are disabled. Imported skill content is not executed.
- Skill publisher trust metadata and client-specific installation adapters are not implemented. Sync uses CLI preview and apply steps.
- The dashboard lists backups but does not track successful restore drills.
- Native client applications, live OAuth consent, physical mobile devices, screen readers and Kubernetes runtime need separate verification.

## Documentation

| Guide | Contents |
| --- | --- |
| [Installation](docs/install/README.md) | Docker, source setup, bootstrap recovery and deployment configuration. |
| [Integrations](docs/integrations.md) | Remote MCP authentication and provider setup. |
| [Dashboard](docs/dashboard.md) | Owner workflows, client configuration and UI behavior. |
| [Management MCP](docs/management-mcp.md) | Unified client-token setup, optional management scopes and security boundaries. |
| [Gateway compatibility](docs/compatibility/gateway.md) | Transports, authorization, approvals and resource limits. |
| [Backup and restore](docs/install/backup-restore.md) | Encrypted backups, offline restore and key rotation. |
| [Public deployment](docs/security/public-deployment.md) | HTTPS proxy, MFA and network boundaries. |
| [API contracts](docs/contracts.md) | Routes, data model and response conventions. |
| [Rename compatibility](docs/rename-compatibility.md) | Existing volumes, tokens, encryption and approval metadata. |

## Development

WhereMyMCP uses TypeScript, Fastify, SQLite WAL and an owner dashboard built with React, Tailwind CSS and shadcn/ui. Node.js 22.19.0+ and npm are required. Native SQLite and Argon2 dependencies may need a compiler toolchain when prebuilt binaries are unavailable.

```sh
npm ci
npx playwright install chromium
npm test
npm run typecheck
npm run build
npm run cli -- --help
```

To work on the dashboard, run `npm run dev` and `npm run dev:web` side by side; the second one reloads on every change and passes API calls to port 8080.

On Linux, Chromium may also need system dependencies; CI uses `npx playwright install --with-deps chromium`. For running from source, configure the data directory and external master-key path using the [installation guide](docs/install/README.md).

```text
src/            API, authentication, vault, providers and CLI
src/gateway/    MCP transport, discovery and call policy
web/            Owner dashboard source; `npm run build:web` writes it to public/
tests/          Unit, integration, browser and container checks
deploy/         Container initialization, proxy example and Helm chart
docs/           Installation, integrations and API guides
```

Tests cover browser workflows, SDK calls, backup/restore, migrations and OAuth failure paths. Live provider consent and installed-client compatibility require their own checks.

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for changes. See [CHANGELOG.md](CHANGELOG.md) for repository history.

## License

Licensed under the [MIT License](LICENSE), copyright 2026 Rizki Darmawan. Package metadata retains `private: true` to prevent accidental npm publication. The setup instructions build from source and do not assume a published image or package.
