---
name: java-testing
description: Write Java tests that give evidence - JUnit 5 structure, real collaborators before mocks, parameterized boundaries, Testcontainers for integration. Use when adding or fixing tests in a Java project.
---

# Java testing

Purpose: tests in a Java build are run by the build tool. A test that the build does not
pick up, or that passes without asserting, is not evidence.

## Do

- Follow the conventions the build already has: `src/test/java`, the same package as the
  class under test, names the runner matches (`*Test`, `*IT` for integration).
- Prefer a real collaborator or an in-memory fake to a mock. Mock only what is slow,
  external or not deterministic, and assert on results, not on the calls you scripted.
- Put boundaries in a `@ParameterizedTest`: equal, adjacent, empty, null, overflow.
- For code that talks to a database or a broker, test against the real thing in a container
  when the project uses Testcontainers; an embedded substitute hides dialect differences.
- Express architecture rules as tests (ArchUnit) so that a forbidden dependency fails the
  build instead of waiting for a review.

## Do not

- Disable a test (`@Disabled`, a skipped profile) to get a green build.
- Depend on test order, wall-clock time or shared static state.
- Raise coverage with tests that call code and assert nothing.

## Verify

Run the module's tests through the build tool, not only from the IDE, and see the new test
fail once before the fix.
