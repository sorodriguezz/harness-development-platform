---
name: java-concurrency
description: Reason about shared state in Java - visibility, atomicity, thread confinement, executors and virtual threads. Use for race conditions, deadlocks, or code that runs on more than one thread.
---

# Java concurrency

Purpose: code that is correct on one thread says nothing about two. Decide who owns each
piece of mutable state before changing how it is used.

## Do

- List the shared mutable state and, for each, the rule that protects it: confined to one
  thread, immutable, guarded by one named lock, or held in a concurrent structure.
- Treat check-then-act and read-modify-write as one step: `computeIfAbsent`, `compareAndSet`,
  or a lock held across both. Two atomic calls in a row are not atomic.
- Publish objects safely: `final` fields, or a `volatile`/locked reference. A field written
  by one thread and read by another without either is a visibility bug even if it "works".
- Give every executor a bounded queue, a name and a shutdown. Propagate interruption:
  restore the flag or rethrow; never swallow `InterruptedException`.
- Use virtual threads for blocking I/O only when the project's Java version supports them,
  and avoid pinning them inside `synchronized` blocks that block.

## Do not

- Fix a race with `Thread.sleep`, a retry or a wider `synchronized` you cannot justify.
- Take two locks in different orders in different places.
- Share `SimpleDateFormat`, an `EntityManager` or any other non-thread-safe object.

## Verify

Reproduce with a test that starts the competing operations together (a latch, many
iterations) and asserts an invariant. A race you cannot reproduce is not shown to be fixed.
