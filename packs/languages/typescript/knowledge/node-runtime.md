# Node runtime

## Event loop

JavaScript runs on one thread. A long synchronous computation, a synchronous file read in a
request handler or a catastrophic regular expression blocks every other request.

## Promises

A promise that is neither awaited nor returned is detached: its rejection is not handled by
the caller. `Promise.all` rejects on the first failure and leaves the others running;
`Promise.allSettled` waits for all of them.

## Package managers and lockfiles

`package.json` declares ranges; the lockfile (`package-lock.json`, `pnpm-lock.yaml`) records
the exact versions installed. A change without a lockfile change, or a lockfile change
without a reason, deserves a second look. Install scripts run arbitrary code.

## Tools

tsc for type checking; ESLint or Biome for static analysis; Vitest, Jest or the built-in
test runner for tests; fast-check for properties; Stryker for mutation testing;
dependency-cruiser and Knip for architecture and unused code.
