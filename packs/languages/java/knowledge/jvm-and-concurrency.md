# JVM memory model and concurrency

## Heap, stack and object lifetime

Objects live on the heap and are reclaimed by the garbage collector when unreachable. Local
variables and call frames live on the thread's stack. A reference kept in a static field, a
cache without eviction or a listener that is never removed keeps the object alive: that is
what a memory leak is on the JVM.

## Visibility and ordering

The Java Memory Model does not promise that a write by one thread is seen by another unless
there is a happens-before relation between them: a `volatile` write and a later read, the
release and acquisition of the same monitor, `Thread.start` and `join`, or the completion
of a `final` field's constructor. Without one, a reader may see a stale value indefinitely.

## Atomicity

`volatile` gives visibility, not atomicity: `count++` on a volatile field still loses
updates. Compound actions need a lock, an atomic class or a concurrent collection method
that performs the whole step.

## Threads and executors

Platform threads are scarce; pool them with a bounded queue and a rejection policy. Virtual
threads (Java 21 and later) are cheap and suit blocking I/O, but a virtual thread that
blocks while holding a monitor pins its carrier thread.

## Garbage collection

The default collector on current JDKs is G1. Tune only with measurements: a Java Flight
Recorder recording shows allocation rate, pause times and the objects that are retained.
