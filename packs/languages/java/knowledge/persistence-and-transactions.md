# Persistence and transactions

## Transaction boundaries

A transaction should cover one business operation. In Spring, `@Transactional` is applied
by a proxy around the bean: a call between methods of the same class bypasses it, and by
default a checked exception does not cause a rollback.

## Lazy loading and the N+1 problem

A lazy association is loaded on first access, with one query per parent when accessed in a
loop. Load what a use case needs in the query that needs it: a fetch join, an entity graph
or a projection. Detect N+1 by counting statements in a test, not by inspection.

## Locking

Optimistic locking adds a version column and fails the second writer; it suits rare
conflicts. Pessimistic locking (`SELECT ... FOR UPDATE`) blocks the second reader; it suits
frequent conflicts on few rows. A unique constraint is the simplest guard against inserting
the same thing twice.

## Isolation

`READ COMMITTED` allows non-repeatable reads and lost updates in read-modify-write code.
Raising isolation has a cost and behaves differently per database: test the anomaly on the
database the project uses.
