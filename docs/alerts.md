# Telegram alerts

Alerts send a short plain-text message to one Telegram chat, the owner's, when something sensitive happens. They are off by default. The gateway sends nothing anywhere else: there is no telemetry, and no webhook yet.

## Set up

1. In Telegram, create a bot with @BotFather and copy its token.
2. Send the bot any message from the chat that should receive alerts, then find that chat's ID. A group ID is negative.
3. In the dashboard, open Settings, then Alerts. Enter the token and the chat ID, choose Send alerts, and save. Saving asks for the owner password and, with two-step login, an authenticator code.
4. Choose Send test. If Telegram refuses the message, the dashboard says so: check the token and chat ID.

The token and chat ID are stored encrypted with the instance key. They are never shown again, never included in exports, never written to the audit log or to the container log, and never returned by the API. Management clients cannot read or change alert settings.

## What is sent

| Event | When |
| --- | --- |
| Client created, token rotated, client revoked | Any client change, by the owner or by a management client |
| Management access changed | A client's management permissions changed |
| Token used from a new address | A client token is used from an address it was not used from before, including its first use |
| Token refused from a blocked address | An allowed-addresses list refused a token (at most once per client in ten minutes) |
| Write policy changed | A server's write policy was set to "Run everything" or "Ask for deletes only" |
| Server address or account changed | A server's URL or account changed |
| Server disabled, Server enabled | A server was turned off or on |
| Tool class or enable changed, Tools enabled in bulk | A tool's class or enabled state changed |
| Profile access changed | A profile's grants changed |
| Emergency stop changed | Emergency stop was turned on or off |
| Alert settings changed | Alerts were turned on, or their chat changed |
| Delete ran | A delete tool ran directly, or an approved delete ran |
| Management deleted an item | A management client deleted a server, profile or account |

Each message has the event, the client name, the server and tool name where they apply, the time in UTC, and the IP address of the request. A management delete names the item deleted. Nothing else is sent: no tool arguments, no results, no tokens, and no URLs with query strings. Names come from the dashboard or from management clients, so they are cleaned before sending: line breaks, control characters and bidirectional text are replaced with spaces, and long names are cut.

A message looks like this:

```
wheremymcp: Delete ran
Client: Laptop
Server: Dokploy
Tool: application-delete
Time: 2027-01-02T10:00:00.000Z
IP: 203.0.113.7
```

## Limits and failures

- Alerts are sent after the action is recorded. They never delay or block the action.
- Each kind of event sends at most one message a minute and twenty an hour. Events over the limit are not dropped: they are listed in a summary, by kind and client, at most every ten minutes.
- Delete events have their own kinds, so a burst of deletes cannot use up the quota of policy or client events.
- A message that fails is tried three times. After the third failure the gateway writes an `alert.failed` audit event and shows a warning on the Overview page. The next successful message clears the warning.
- The queue is in memory. A restart loses messages not yet sent.
- The channel posts only to api.telegram.org over HTTPS. Redirects are refused and private addresses are blocked, as for every outbound request.

## Backup and restore

Alert settings are part of the database, so a backup restore brings them back as they were in the backup. A backup made before alerts existed turns them off. The restore report says so.

## Rollback

An older release ignores the alert settings. Alerts stop, nothing else changes, and the settings stay in the database for when the newer release returns. No schema change was made.
