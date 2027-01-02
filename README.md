# WhereMyMCP

WhereMyMCP is a self-hosted gateway for MCP tool servers. Agent clients, such as Claude Code or Codex, connect to one endpoint on your own instance. You decide which servers and tools each agent may use, and you approve risky calls in the dashboard or, where you enable it, in the agent's own confirmation dialog.

Without a gateway, every agent client keeps its own copy of each server's credentials and sees every tool the server offers. WhereMyMCP keeps the provider credentials on your instance, gives each agent its own revocable token, and holds writes and deletes for your approval unless you allow them for a trusted server.

**Who it is for:** one person who runs AI agents and wants one place to control their tool access. An instance has one owner, one database and one replica.

**Do not use it when:**

- several people need their own accounts, or you want a hosted service. There is no multi-tenant mode and no hosted control plane.
- your clients need MCP resources, prompts, the legacy HTTP+SSE transport or resumable sessions. Only Streamable HTTP is implemented.
- you want to run stdio commands you do not trust. Stdio servers run with the gateway's rights and without a sandbox.
- you cannot keep the external master key and the encrypted backups safe. Losing the key makes credentials and backups unrecoverable.
- one agent and one trusted server are all you need. A direct client configuration is simpler.

**Status:** development release. Read the [current limitations](#current-limitations) before you deploy.

![WhereMyMCP overview with tool calls per day, enabled tools, active clients and the list of servers](assets/dashboard-preview.png)

*Dashboard preview from an isolated test instance.*

[Quick start](#quick-start) · [Connect an agent](#connect-an-agent) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md)

## Features

| Capability | What you control |
| --- | --- |
| MCP gateway | Register Streamable HTTP servers and stdio commands, and discover their tools through one `/mcp` endpoint. |
| Tool approval | Enable the current tools of selected trusted servers in bulk, or review them one by one. Metadata changes quarantine affected tools until you approve them again. A tool's risk class comes from the server's own hints, so a tool marked read-only (and not destructive) runs without approval: bulk-enable only servers you trust. |
| Profiles and clients | Choose whole servers or single tools for each profile. Issue, rotate, expire or revoke client tokens. |
| Multiple accounts | Keep account connections under distinct aliases and stable IDs, with encrypted provider credentials. |
| Write policy | Per server: write and delete calls need your approval, or only deletes do, or they all run directly. Running directly includes deletes, with no second chance. |
| Approvals | Approve or reject a blocked call in the dashboard. Each approval covers one client, one tool and one exact argument object, once. |
| Management MCP | Optional Read, Write or Delete administration on a client token, over the same `/mcp` connection. |
| Owner dashboard | Manage connections, servers, access, clients, skills, MFA, audit events and backups. |
| Backup and portability | Create and download encrypted backups, restore offline, and preview credential-free configuration imports. |
| Reviewed skills | Preview imported skill files and approve them. File sync runs through the CLI, in a plan step and an apply step. |

How approval classes are assigned, and what the write policy changes, is in [security model](docs/security/model.md#approval-rules).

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

### Requirements

- Git.
- Docker Engine with Docker Compose v2. The image is built from source, so Node.js is not needed on the host for this path.
- Network access for the first build, which pulls the base image and npm packages.
- Port 8080 free on 127.0.0.1. `HUB_PORT` changes it.
- A browser on the same machine, to open the dashboard.

### 1. Get the code and start the instance

```sh
git clone https://github.com/rizkidarmawan21/wheremymcp.git
cd wheremymcp
docker compose build init
docker compose up -d --wait
docker compose ps
curl --fail http://127.0.0.1:8080/health/ready
```

The `init` service builds the shared image and prepares persistent state and secret volumes. The `hub` service starts after initialization. `--wait` returns when the hub passes the health check that the image defines. Port 8080 binds to `127.0.0.1` by default.

To use another port, set `HUB_PORT` on every `docker compose` command, for example `HUB_PORT=9090 docker compose up -d --wait`, or put `HUB_PORT=9090` in a `.env` file next to `compose.yaml`. Then use that port in every URL in this guide, including the health check. The default `HUB_ORIGIN` follows the port.

### 2. Claim the owner account

Open **[http://127.0.0.1:8080](http://127.0.0.1:8080)**. Read the one-time setup token:

```sh
docker compose exec hub cat /secrets/bootstrap.token
```

Enter the token within 30 minutes and create the owner account. Passwords require at least eight characters, including lowercase, uppercase, a number and a symbol. Save the recovery codes when they appear; they are shown once.

Log in and enable authenticator MFA under **Security**. Owner claim closes bootstrap setup. For an expired setup token or a source installation, follow the [installation guide](docs/install/README.md).

### 3. Add a server and connect an agent

1. If your server needs a credential, add it under **Accounts**.
2. Under **MCP servers**, choose **Add server** and enter its URL, or choose the command form for a stdio server. Leave **I trust this server** on to enable its current tools, and **Give the Default profile access** on to let agents use them.
3. To limit which tools agents get, open **Profiles** and choose **Edit tools**. To correct how a tool is classified, use **Tools**. Tools that a refresh finds later stay off until you enable them.
4. Under **Agent clients**, choose **Connect an agent**. Save the token when it appears, and follow the steps shown under it.

Changing a stdio command, its arguments or variables, or a remote URL, account or private address pauses the server until you choose **Enable tools**. Changing the command, URL or account also resets the write policy to approve, unless you allow direct runs in that same edit. For the pause and the 256-tool limit, see [large servers](docs/dashboard.md#large-servers).

Write and delete calls need approval under **Approvals**, unless the server lets its tools run directly (write policy `allow`). A blocked call appears there by itself: approve it, then ask the agent to repeat the same call. See [gateway compatibility](docs/compatibility/gateway.md) for protocol details and limits.

## Connect an agent

The default gateway endpoint is `http://127.0.0.1:8080/mcp`. For Claude Code, run these in bash or zsh on Linux or macOS. `read -rs` shows nothing and keeps the token out of the shell history.

```sh
read -rs WHEREMYMCP_TOKEN && export WHEREMYMCP_TOKEN
claude mcp add --transport http --scope user wheremymcp http://127.0.0.1:8080/mcp --header 'Authorization: Bearer ${WHEREMYMCP_TOKEN}'
```

Codex, configuration files, Cursor and the other clients the dashboard supports are covered in [connect an agent](docs/connect-agents.md).

## Manage WhereMyMCP through MCP

Agents can also administer the gateway over the same `/mcp` connection and client token. Management starts off. You turn it on per client under **Agent clients**, with **View settings**, **View and change settings** or **Full control**. Only the owner can grant management access or rotate a management-enabled client token.

Management Write can issue ordinary agent tokens, change access and re-enable a paused server's current tools. It cannot set a server's write policy to `allow` or `deletes_only`. Treat it as configuration administration. See [Management MCP](docs/management-mcp.md) for scopes, tools and migration.

## Connections and integrations

- Remote MCP endpoints can use bearer-token, API-key or remote OAuth connections.
- Native GitHub tools cover repositories, issues, file reads, issue creation and comments.
- Native Google tools cover Calendar and Drive operations within the configured app's granted scopes.
- Native Slack tools cover conversations, channel history and messages within the configured app's permissions.

OAuth integrations use your own provider app configuration. Consent, app verification, provider scopes and quotas still apply. See [connections and integrations](docs/integrations.md). Live provider consent has not been verified by the local fixture tests.

## Security

- The owner signs in with a password, optional authenticator MFA and one-use recovery codes. Agents use separate, hashed, revocable client tokens, each bound to a profile.
- Provider credentials and backups are encrypted. Keep the master key apart from the state and the backups. Losing it prevents recovery.
- Every tool call checks current access, connection state, tool approval and metadata fingerprint.
- Metadata addresses are always blocked, even with an exception. Other private addresses are blocked unless you add an exact IP exception. No telemetry is sent.
- Delete confirmation in the client's chat dialog is off by default. It trusts the client program to ask, so see [confirm deletes in chat](docs/dashboard.md#confirm-deletes-in-chat) before you turn it on.
- Public mode needs an exact HTTPS origin, trusted proxy IPs and owner MFA.

The full security facts are in the [security model](docs/security/model.md). Read the [public deployment guide](docs/security/public-deployment.md) before you expose the service, and [SECURITY.md](SECURITY.md) for how to report a vulnerability.

Updating an existing Docker instance is covered in the [installation guide](docs/install/README.md#updating-a-docker-instance).

## Current limitations

- Single owner and single replica. There is no multi-tenant or hosted control plane.
- Agents connect through Streamable HTTP. Resources, prompts, legacy HTTP+SSE transport and resumable sessions are not implemented.
- Stdio servers run with the rights of the gateway process, without a sandbox. The default container image has no `npm`, `npx` or `uvx`. To add npm and npx, see [stdio servers](docs/integrations.md#stdio-servers).
- One MCP server may offer at most 256 tools. A larger list is refused, so reduce the server's toolset first. See [large servers](docs/dashboard.md#large-servers).
- Shell hooks are disabled. Imported skill content is not executed.
- Skill publisher trust metadata and client-specific installation adapters are not implemented. Sync uses CLI preview and apply steps.
- The dashboard lists backups but does not track successful restore drills.
- Native client applications, live OAuth consent, physical mobile devices, screen readers and Kubernetes runtime need separate verification.

## Documentation

| Guide | Contents |
| --- | --- |
| [Installation](docs/install/README.md) | Docker, source setup, bootstrap recovery, updates and deployment configuration. |
| [Connect an agent](docs/connect-agents.md) | Client commands and configuration files, token handling. |
| [Integrations](docs/integrations.md) | Remote MCP authentication, stdio servers and provider setup. |
| [Dashboard](docs/dashboard.md) | Owner workflows, large servers and UI behavior. |
| [Security model](docs/security/model.md) | Owner and agent access, approval rules, encryption and operations. |
| [Management MCP](docs/management-mcp.md) | Unified client-token setup, optional management scopes and security boundaries. |
| [Gateway compatibility](docs/compatibility/gateway.md) | Transports, authorization, approvals and resource limits. |
| [Backup and restore](docs/install/backup-restore.md) | Encrypted backups, offline restore and key rotation. |
| [Public deployment](docs/security/public-deployment.md) | HTTPS proxy, MFA and network boundaries. |
| [API contracts](docs/contracts.md) | Routes, data model and response conventions. |
| [Rename compatibility](docs/rename-compatibility.md) | Existing volumes, tokens, encryption and approval metadata. |

## Development

WhereMyMCP uses TypeScript, Fastify, SQLite WAL and an owner dashboard built with React, Tailwind CSS and shadcn/ui. It needs Node.js 22.19.0 or newer. Setup, tests and the change process are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Licensed under the [MIT License](LICENSE), copyright 2026 Rizki Darmawan. The setup instructions build from source and do not assume a published image or package.
