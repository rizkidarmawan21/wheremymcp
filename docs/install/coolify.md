# Coolify behind a VPN

This setup publishes the gateway only on the server's address in a private network that encrypts traffic, such as NetBird, Tailscale or WireGuard. For a public HTTPS address, use [public deployment](../security/public-deployment.md) instead.

1. Create an application from the repository with build pack **Docker Compose** and base directory `/deploy/coolify`. Do not set a domain.
2. Set `VPN_ADDRESS` to the server's VPN IP address and `HUB_ORIGIN` to `http://<VPN_ADDRESS>:8787`. To use another port, set `VPN_PORT` too.
3. Deploy, then open the `HUB_ORIGIN` address from a device in the VPN.
4. Read the setup token in the terminal of the `hub` container in Coolify: `cat /secrets/bootstrap.token`. It works for 24 hours. Claim the instance, then turn on two-step login under **Security**.

Every device that the VPN lets through can reach the login page, so limit access in the VPN's rules. Agents use the same address, also on the server itself.

The Compose file sets `HUB_SESSION_IDLE_MS` to 43200000 (12 hours), so an idle owner session lasts 12 hours. The owner session still ends 12 hours after login (`HUB_SESSION_TTL_MS`), whatever the activity.

## Use it from anywhere with NetBird Reverse Proxy

A NetBird Reverse Proxy service gives the gateway an HTTPS address on the public internet.

1. First set up the instance on its VPN address and turn on two-step login. Without it, the gateway refuses to start in public mode.
2. In NetBird, point the service at `http://<VPN_ADDRESS>:8787` with **Pass Host Header** on. Do not use its login page (SSO, password or PIN): agents cannot pass it.
3. In Coolify, set `HUB_ORIGIN` to the HTTPS address of the service, `HUB_PUBLIC_MODE=true`, `HUB_PRIVATE_NETWORK=false`, and `HUB_TRUSTED_PROXIES` to your NetBird network range, because the proxy's address can change. Any device in that range that reaches port 8787 can send forwarded headers and so claim any client address, which defeats the allowed-address list for that device. Limit who can join the network, or let only the reverse proxy reach port 8787. Redeploy.
4. In NetBird's access policies, let only the proxy reach port 8787.

After this, the gateway answers only on the HTTPS address, also for agents on the server itself.

The volumes `state` and `secrets` hold the database and the master key. Deleting the application with its volumes deletes both. The `home` volume only caches packages.

## Server log

The gateway writes one JSON line per event to the container log: each request (not health probes, dashboard files or successful checks for waiting approvals), each call to an MCP server or provider, the start and exit of command servers (stdout), and server errors (stderr). Request bodies, headers, query strings, arguments and error text are not logged.

In Coolify, open the application logs and pick the `hub` container. A failed request shows an id such as `req-7b` in the dashboard: search for it. Ids start again after a restart, so compare the time too. The Compose files keep at most 3 files of 10 MB.
