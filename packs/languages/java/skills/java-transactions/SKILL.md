---
name: java-transactions
description: Keep Java persistence code correct under transactions - boundaries, propagation, lazy loading, N+1 queries and locking. Use when changing services or repositories that read or write a database.
---

# Java transactions and persistence

Purpose: a change to persistence code is correct only if it is correct when two requests
run at once and when the transaction rolls back.

## Do

- Find the transaction boundary first: which method opens it, and what it must cover. One
  business operation is one transaction; do not split it across calls that can interleave.
- With Spring, remember that `@Transactional` works through a proxy: a call from the same
  class does not start a transaction, and by default only unchecked exceptions roll back.
- Read what a method needs inside the transaction. A lazy association touched after it ends
  fails; one touched in a loop is an N+1 query. Fetch it with the query that needs it.
- For a read-check-write sequence choose the protection on purpose: an optimistic version
  column, a pessimistic lock, or a unique constraint that makes the database decide.
- Keep the domain free of persistence types when the architecture says so: entities and
  repositories at the edge, rules in plain objects.

## Do not

- Catch an exception inside a transaction and continue as if nothing happened: the
  transaction may already be marked for rollback.
- Call a remote service or publish a message while holding a database transaction open.
- Widen isolation or add a lock "to be safe" without a test that shows the anomaly.

## Verify

A test that runs the operation concurrently, or forces the rollback, and checks the stored
state. For N+1, count the statements a use case issues; do not judge it by reading code.
