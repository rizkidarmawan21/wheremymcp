# Coolify behind a VPN

This setup publishes the gateway only on the server's address in a private network that encrypts traffic, such as NetBird, Tailscale or WireGuard. For a public HTTPS address, use [public deployment](../security/public-deployment.md) instead.

1. Create an application from the repository with build pack **Docker Compose** and base directory `/deploy/coolify`. Do not set a domain.
2. Set `VPN_ADDRESS` to the server's VPN IP address and `HUB_ORIGIN` to `http://<VPN_ADDRESS>:8787`. To use another port, set `VPN_PORT` too.
3. Deploy, then open the `HUB_ORIGIN` address from a device in the VPN.
4. Read the setup token in the terminal of the `hub` container in Coolify: `cat /secrets/bootstrap.token`. It works for 24 hours. Claim the instance, then turn on two-step login under **Security**.

Every device that the VPN lets through can reach the login page, so limit access in the VPN's rules. Agents use the same address, also on the server itself.

The volumes `state` and `secrets` hold the database and the master key. Deleting the application with its volumes deletes both. The `home` volume only caches packages.
