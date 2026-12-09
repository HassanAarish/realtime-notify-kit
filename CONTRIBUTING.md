# Contributing to realtime-notify-kit

Thanks for helping. Bug reports, new stores, documentation and tests are all welcome. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting problems

- **Bugs:** [open a bug report](https://github.com/HassanAarish/realtime-notify-kit/issues/new?template=bug_report.yml). Include your versions of realtime-notify-kit, socket.io, socket.io-client, React and Node.js, and the smallest code that shows the problem.
- **Ideas:** [open a feature request](https://github.com/HassanAarish/realtime-notify-kit/issues/new?template=feature_request.yml). For anything big, open an issue before writing code.
- **Security problems** (for example, a way to read another user's notifications): report them privately, see [SECURITY.md](SECURITY.md).

Never paste real tokens, secrets or user data into issues.

## Development setup

You need Node.js 22 or newer (`nvm use` reads `.nvmrc`).

```bash
git clone https://github.com/HassanAarish/realtime-notify-kit.git
cd realtime-notify-kit
npm install
npm run typecheck   # also type-checks the README examples (tests/readme/)
npm test            # server, client and React tests, no database needed
npm run build
```

The server tests start real Socket.IO servers and connect real socket.io-client sockets in the same process, so they test the actual protocol.

### Integration tests (real MongoDB and Redis)

```bash
docker run -d -p 27017:27017 mongo:8
docker run -d -p 6379:6379 redis:7
MONGO_URL=mongodb://127.0.0.1:27017 REDIS_URL=redis://127.0.0.1:6379/15 npm run test:integration
```

They run the store contract against MongoDB, and two Socket.IO servers joined through the Redis adapter. They use their own database and keys and clean up afterwards. Without `MONGO_URL` / `REDIS_URL` they're skipped.

### Type check as a user would

```bash
npm run test:types
```

This packs the package, installs it in a throwaway project, type-checks typical server, browser and React code in CommonJS, ES module and bundler projects, and loads it with `require()` and `import`.

## Project layout

| Path | What it is |
| :-- | :-- |
| `src/server/notifier.ts` | `Notifier`: authentication, rooms, `notify`, and the socket request handlers |
| `src/server/ids.ts` | Time-ordered notification ids |
| `src/client/client.ts` | `NotificationClient`, for the browser |
| `src/react/index.ts` | `useNotifications` and `useOnNotification` |
| `src/types.ts` | Shared types and event names (no imports, so browser code never pulls in server code) |
| `src/stores/` | `NotificationStore`, `MemoryStore`, `MongoStore` |
| `tests/` | Unit tests, the shared store contract, integration tests, README type checks |

## Guidelines

- **Users must only ever reach their own notifications.** The user id comes from `authenticate`, never from the browser.
- **Treat everything from the browser as untrusted.** Validate request payloads in the server handlers.
- **Keep browser entry points free of server code.** `src/client` and `src/react` may only import `src/types.ts` and each other.
- **Every store must pass the shared contract** in `tests/store-contract.ts`, plus integration tests if a server can run in CI.
- **No runtime dependencies.** `socket.io`, `socket.io-client` and `react` stay optional peer dependencies.
- Add a line under **[Unreleased]** in [CHANGELOG.md](CHANGELOG.md), and use [Conventional Commits](https://www.conventionalcommits.org/) (`feat(stores): add PostgresStore`).

## Pull requests

1. Fork, then create a branch from `main`.
2. Make your change with tests.
3. Run `npm run typecheck`, `npm test` and, if you touched a store or the server, the integration tests.
4. Open the pull request and fill in the template. CI runs unit, integration and consumer type checks.

## Releasing (maintainers)

1. Move the **[Unreleased]** notes under a new version heading in `CHANGELOG.md` and update the links. Commit.
2. `npm version patch|minor|major`, then `git push --follow-tags`.
3. Create a GitHub release for the tag. The [Publish to npm](.github/workflows/publish.yml) workflow runs the checks and publishes with provenance through npm trusted publishing.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
