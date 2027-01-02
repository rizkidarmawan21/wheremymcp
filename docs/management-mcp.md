# Management MCP

Use one Streamable HTTP MCP connection at `/mcp` and one token per client. It serves profile-granted provider tools and optional management tools together.

| Endpoint | Purpose | Credential |
| --- | --- | --- |
| `/mcp` | Provider tools plus owner-enabled management tools | One client token |
| `/mcp/manage` | Compatibility for earlier separate management clients | Existing legacy management token |

Management tools are built in. Do not register WhereMyMCP as an upstream or add these tools to profile grants. The client profile governs provider tools; the client's separate permission field governs management authority using the same credential.

## Setup

1. Sign in to the owner dashboard and open **Agent clients**.
2. For an existing client, choose **Management access** from its actions menu. For a new client, choose **Connect an agent** and select the usual profile and client application.
3. Set **Manage this gateway** to **View settings** (Read), **View and change settings** (Read + Write) or **Full control** (Read + Write + Delete). It starts off. Owner password and authenticator fields appear when permission is selected; MFA is required when enabled for the owner.
4. Save. Existing clients keep their token, endpoint and profile grants. New client tokens appear once. Reload the MCP client to refresh its tool list.
5. Use **Show configuration** for the command or file of your client. Each one references the same `/mcp` endpoint and reads the token from `WHEREMYMCP_TOKEN` (`MCP_WHEREMYMCP_API_KEY` for Hermes).

```toml
[mcp_servers.wheremymcp]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "WHEREMYMCP_TOKEN"
```

The environment variable must reach the process running the client; exporting it in another terminal does not change an already running desktop app. Keep tokens out of committed configuration files. Native interoperability outside the tested Codex version still needs separate verification.

One expiry, rotation and revocation controls both provider and management access. Rotation of a management-enabled token requires owner password/MFA and immediately invalidates the old token. Revocation and management-permission changes apply on the next request, including for an already connected client. Clearing management access keeps provider access and the token intact. The dashboard never retrieves an existing token.

## Earlier installations

Schema v4 preserves all existing client token hashes, grants and legacy management clients. Existing agent clients gain an empty management scope list; no client becomes an administrator automatically. Existing `/mcp/manage` connections continue to work with their `wmm_` token and original tool names. Their rotate/revoke controls remain visible under **Agent clients**. To consolidate, enable management on the agent client, verify its shared `/mcp` connection, then revoke the old separate management token.

## Tools and scopes

A token sees management tools permitted by its scopes, alongside provider tools permitted by its profile. Each call rechecks current token status, expiry and scope. Scopes are independent in the API; the dashboard offers common permission combinations.

The table lists base operation names. On `/mcp`, names carry the `wheremymcp_manage_` prefix, for example `wheremymcp_manage_servers_list`. Imported provider tool names remain valid; a collision gives the built-in tool an available `_builtin_N` alias. Discovery returns the exact current names without duplicates.

| Scope | Tools |
| --- | --- |
| Read | `overview_get`, `diagnostics_get`, `connections_list`, `servers_list`, `tools_list`, `profiles_list`, `profile_get`, `clients_list`, `client_config`, `audit_list` |
| Write | `server_create`, `server_update`, `server_refresh`, `server_auto_approve`, `server_disable`, `tool_approve`, `profile_create`, `profile_clone`, `profile_set_access`, `client_create`, `client_rotate` |
| Delete | `server_delete`, `profile_delete`, `client_revoke` |

Write grants configuration-administrator authority over servers, profile access and ordinary agent credentials. A management agent can issue an ordinary client with a broad profile. This is intentional delegation; give Read to agents that should only inspect the instance. Management calls themselves do not use the ordinary gateway's one-use approvals. Ordinary agent write/delete calls still require those approvals unless their server is set to `allow`.

Management cannot set a server's write policy to `allow` or `deletes_only`; only the owner can, in the dashboard. Be aware what that leaves open: on a server the owner set to `allow`, a management client with Write scope can enable a delete tool, grant it to a profile, issue an ordinary client, and that client can delete on that server with no owner step.

Management cannot add or change a server's private-network exceptions, change the URL of a server that has private-network exceptions, lower a tool's risk below its current or classified level, or bind a stored connection to a server unless the owner pinned that connection's `allowed_origin` to the server's origin. Only the owner can do these in the dashboard.

`client_create` can issue only ordinary clients, and `client_rotate` can rotate only clients without management authority. They return the new ordinary token once, so the MCP client, conversation and tool-result logs can receive that secret. Only the owner can grant management access or rotate a management-enabled client. Connection reads never return provider credentials; client lists never return token hashes.

## Example workflow

Ask the connected agent:

> Register this HTTP MCP endpoint using the existing connection named Personal. Trust its current tools, then give Default access to this server. Show the resulting tool count.

The agent can list existing connection/server/profile IDs, call `server_create`, explicitly call `server_auto_approve` with `trust_server: true`, and replace the chosen profile's access using `profile_set_access`. The server retains normal endpoint validation, private-IP restrictions, metadata quarantine and account binding checks.

`profile_set_access` replaces the entire profile selection; use `confirm_replace: true` and exactly one selector: `server_ids`, `tool_ids`, or `all_available: true`. An empty `tool_ids` clears access. To retain existing grants, include their server/tool selection as well. Unavailable exact tool IDs fail before any grant changes. The built-in Default profile cannot be deleted; deleting a bound custom profile requires an explicit replacement profile.

Delete/revoke tools require `confirm: true`. Enabling server tools requires `trust_server: true`. These arguments make intent explicit but are not a second authentication factor.

## Bounds and security

- Tools are a fixed catalog mapped to existing validated application handlers. There is no generic HTTP, SQL, shell or file-execution tool.
- Unified clients keep the existing random `umcp_` token format. Only SHA-256 hashes are stored. Granting management permissions and rotating privileged tokens require an authenticated owner session, CSRF protection, rate limiting and password/MFA step-up.
- Provider-only tokens have no management authority. No client bearer token authenticates directly to owner REST. Legacy management tokens remain specific to `/mcp/manage`.
- Provider credential editing/consent, owner password/MFA/recovery, management-permission grants, backup/restore and key rotation are not exposed through this catalog.
- An internal one-use dispatch capability binds each reused handler request to the authenticated client, credential source, scope, method and URL. HTTP clients cannot supply this capability themselves.
- Domain changes and accepted/denied management calls identify `management:<client-id>` in audit events. Arguments, results and secret tokens are not written to audit events.
- `tools_list` uses database pagination: default 25, maximum 100 results, optional server/search filters and optional full metadata. Compact results omit schemas and bound descriptions to 240 characters. `profile_get` paginates grants; `audit_list` defaults to 25 and permits at most 100 events. Tool responses over 1 MiB return a controlled error requesting a smaller page.
- Existing registry bounds remain: 128 servers, 256 discovered tools per server, 5000 exact grants per profile. Large registries need multiple profiles.
- Restore with `--invalidate-clients` revokes unified clients and any legacy management tokens. Without invalidation, existing permissions are retained. Older supported backups migrate forward without granting management implicitly.

The gateway emergency stop blocks ordinary provider calls and also makes management read-only: every changing management call is refused with a clear error, and reads still work. Use dashboard token revocation to stop a management client.

Five operations wait for the owner on the Approvals page: `server_delete`, `profile_delete`, `client_create`, `client_rotate` and `client_revoke`. A call without an approval returns an error and changes nothing. After the owner approves the exact call (same client, same arguments), the client repeats it once within 5 minutes. The approval is one use and lives in memory: a restart drops it. Each request shows the resolved values: the server's name, URL and ID, the profile names, the kind and expiry of a new client. If the target is renamed or its URL changes before the owner decides, the request is flagged, cannot be approved, and the owner dismisses it; the agent's repeat call then makes a new request with the new values. An approved request can be withdrawn on the page. Ending the requesting management client, or rotating its token, removes its requests and approvals. Every request and decision in the audit log names the target's ID (a new client has none yet) and the operation. Rollback: an older release does not ask approval for these five operations, so downgrading removes that protection; the data needs no change. The page shows the operation, the target name and the requesting client, never a token. A created or rotated token is returned only to the call that consumed the approval. Chat cannot approve these calls, and no token can.

A management change of a server's URL or account drops that server's profile grants and marks the server "owner must grant". The mark stays through further management repoints. Until the owner saves grants for that server, management cannot grant its tools: `profile_set_access` (including `all_available`) is refused with a message naming the rule, and `profile_clone` skips its grants. Creating a profile or a client grants nothing. An owner's grant clears the mark. A config import marks every imported server the same way. A backup restore brings back the marks and grants exactly as saved.

Limit: a thief who holds a management token can also consume an approval the real agent asked for, since approval is bound to the requesting client, not to the person using its token. The owner sees the requester's name and the arguments, not who sent the repeat call. Rotating the token or revoking the client ends its requests and approvals.

Under Clients, "Revoke management-issued" revokes every agent client that a management client created or gave a new token, after owner password/MFA step-up. Clients whose issuer is not on record, such as tokens issued before the issuer was recorded, stay active and are counted in the result.
