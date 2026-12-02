---
name: typescript-async
description: Write asynchronous Node code that does not lose errors or work - awaited promises, cancellation, bounded concurrency, no blocking of the event loop. Use for promises, streams, timers or I/O.
---

# TypeScript async code

Purpose: in Node a forgotten promise fails silently and a blocked event loop stops
everything. Every asynchronous operation needs an owner that awaits it.

## Do

- Await or return every promise. A promise started and not awaited loses its error and may
  outlive the request that started it.
- Run independent work together with `Promise.all`; use `allSettled` when one failure must
  not hide the others. Bound the concurrency of a fan-out over a list of unknown size.
- Pass an `AbortSignal` through long operations and release what was acquired in `finally`.
- Keep CPU-heavy or synchronous file work off the request path.
- Make timeouts explicit, and clear the timer when the work finishes first.

## Do not

- Mix callbacks and promises in one flow, or wrap an already-async function in `new Promise`.
- Use `await` inside a loop when the iterations are independent, or `forEach` with an async
  callback: it does not wait.
- Catch an error only to log it and continue with state that is now wrong.

## Verify

A test for the failure path: the rejected call, the timeout, the cancellation. Assert that
nothing is left running, with fake timers where time matters.
