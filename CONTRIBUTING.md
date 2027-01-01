# Contributing

Thanks for looking at WhereMyMCP. It is a one-maintainer project, so small, focused changes get reviewed fastest. WhereMyMCP is licensed under the [MIT License](LICENSE), and contributions are accepted under the same license.

## Before you start

- **Security problem?** Do not open a public issue. Report it privately as described in [SECURITY.md](SECURITY.md).
- **Bigger than a small fix?** Open an issue first and describe the change, so work is not wasted.
- **Picking an issue:** choose one with a clear description. A documentation fix, or a test for behavior the docs already promise, is a good first change.
- **Comment on the issue** when you start, so two people do not work on the same change.

## Set up

You need Git, Node.js 22.19.0 or newer (the `engines` field in `package.json`), and npm. Native SQLite and Argon2 modules may need a C and C++ toolchain and Python 3 when no prebuilt binary exists for your platform. Docker is needed only for container checks.

```sh
git clone https://github.com/rizkidarmawan21/wheremymcp.git
cd wheremymcp
npm ci
npx playwright install chromium
```

On Linux, Chromium may need system libraries. CI uses `npx playwright install --with-deps chromium`.

## Run the checks

```sh
npm test
npm run typecheck
npm run build
npm audit --audit-level=high
```

`npm test` runs `npm run build:web` first, then all tests, including browser tests that use Chromium. Tests must not contact live providers or need real credentials.

For container changes, also run `docker compose config --quiet`, then build the image from source and run the compose smoke test. For chart changes, run `helm lint` and `helm template` on `deploy/helm/wheremymcp`. [`.github/workflows/ci.yml`](.github/workflows/ci.yml) shows the exact commands CI runs.

Optional dashboard screenshots: `HUB_CAPTURE_DASHBOARD=true npm test` saves them in the ignored `docs/evidence/` folder.

## Work on the dashboard

The first run needs a data directory, a master key and a setup token. Run these once from the repository root, in one shell:

```sh
npm ci
export HUB_DATA_DIR="$PWD/.local/state"
export HUB_MASTER_KEY_FILE="$PWD/.local/secrets/master.key"
export HUB_BOOTSTRAP_TOKEN_FILE="$PWD/.local/secrets/bootstrap.token"
npm run cli -- init
cat "$HUB_BOOTSTRAP_TOKEN_FILE"
```

`init` creates the master key and the token, and the `cat` prints the token you enter when you claim the owner. Keep `.local/` out of commits.

Start the gateway in the shell where you set the variables:

```sh
# Terminal 1: the shell with the HUB_* variables
HUB_ORIGIN=http://localhost:5173 npm run dev
```

Start the dashboard in a second terminal. It needs no variables:

```sh
# Terminal 2: any shell in the repository root
npm run dev:web
```

The Vite dev server reloads on every change and passes API calls to the gateway on port 8080. Open **http://localhost:5173** (the Vite port), not the gateway address. The gateway answers 403 to claim and login from that origin unless it is listed in `HUB_ORIGIN`, which is why terminal 1 sets it. If the master key file does not exist yet, `npm run dev` fails with `ENOENT`. Run `init` first.

The [source install steps](docs/install/README.md#source-install) describe the same variables for a production-style run.

## Code layout

```text
src/            API, authentication, vault, providers and CLI
src/gateway/    MCP transport, discovery and call policy
web/            Owner dashboard source; `npm run build:web` writes it to public/
tests/          Unit, integration, browser and container checks
deploy/         Container initialization, proxy example and Helm chart
docs/           Installation, integrations and API guides
```

## Rules for changes

- Keep changes proportional. Avoid unrelated refactors.
- Keep one owner and deny-by-default authorization. Do not add hidden provider access, telemetry or other command execution.
- The gateway may run only the stdio commands that the owner registered.
- A new external dependency needs a concrete reason.
- For a behavior change, add a regression or acceptance test first, watch it fail, then make the smallest change that passes it.
- Keep secrets, database files and backup artifacts out of commits and the build context.
- Do not commit generated screenshots, test logs, internal plans or audit reports as product documentation.
- Write comments, commits, pull requests and client documents in plain English.
- Do not claim published signatures, multi-architecture runtime support, provider approval or client compatibility from workflow or source files alone.

## Pull requests

Use the pull request template. Say what a user sees change, which checks you ran and what they returned, and what remains untested or limited. Link the issue. Security-sensitive reports follow [SECURITY.md](SECURITY.md), not a pull request.
