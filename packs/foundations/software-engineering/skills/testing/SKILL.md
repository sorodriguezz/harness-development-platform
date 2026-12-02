---
name: testing
description: Write tests that fail when behaviour is wrong - behaviour over implementation, boundaries, negative and failure cases, reproduction before a fix. Use when changing behaviour, fixing a defect or adding tests.
---

# Testing

Purpose: a test is evidence. It must fail when the behaviour it names is broken, and stay
green when only the implementation changes.

## Do

- Test observable behaviour through the public interface, not private structure.
- For a defect: first write the test that reproduces it and see it fail, then fix.
- Cover the boundaries the code decides: equal, adjacent, empty, first and last, overflow.
  An interval `[start, end)` needs the adjacent case; `<` versus `<=` is decided there.
- Include negative and failure cases: invalid input, missing data, a dependency that fails.
- State properties when they exist (symmetry, idempotence, round trip) and check them over
  generated inputs with a reproducible seed.
- Keep tests deterministic: control time, randomness and order.

## Do not

- Delete, skip or weaken a test to make a change pass. Acceptance tests are protected:
  changing them needs the approval of the person who owns the requirement.
- Assert on mocks you configured yourself and call it coverage.
- Add a test that cannot fail.

## Verify

- Each acceptance criterion has a test that fails if the criterion is violated.
- Mutating a boundary operator in the changed code makes some test fail.
- The full required suite passes on the exact candidate, not on an earlier version.
