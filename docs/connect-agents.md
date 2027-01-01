# Connect an agent

The default gateway endpoint is `http://127.0.0.1:8080/mcp`. In the dashboard, open **Agent clients** and choose **Connect an agent**. The token appears once, so save it before you close the dialog. Rotation shows a new token the same way.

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

For Codex, the configuration file alternative is this in `~/.codex/config.toml`:

```toml
[mcp_servers.wheremymcp]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "WHEREMYMCP_TOKEN"
```

Set `WHEREMYMCP_TOKEN` in the environment used to launch the client, using the token shown at creation or rotation. A desktop app does not see a variable exported in another terminal, so start it from an environment that has the variable. Keep the credential out of committed configuration files.

The dashboard shows the command for your gateway address, and also has commands for Gemini CLI, Hermes, OpenCode and Pi. Cursor has no command for adding a server, so it uses a configuration file. The dashboard also generates configurations for Claude Code, Cursor, Gemini, Hermes, OpenCode and Pi, plus transport guidance for other clients.

Installed client versions still need their own compatibility check. A generated command or configuration alone does not prove interoperability. The [compatibility report](compatibility/gateway.md) records the official SDK transports exercised locally.

For the management tools, see [Management MCP](management-mcp.md). Existing client configuration needs no new token, URL or second MCP entry when you enable management access.
