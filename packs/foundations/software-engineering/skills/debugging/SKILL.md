---
name: debugging
description: Find the cause of a failure before changing code - reproduce, narrow, form one hypothesis at a time, confirm with evidence. Use when behaviour is wrong and the cause is unknown.
---

# Debugging

Purpose: fix the cause, not the symptom. A change made without understanding the failure is
a guess, and a guess that happens to pass hides the defect.

## Method

1. **Reproduce.** Get a failing command or test. If you cannot reproduce it, say so; do not
   patch blind.
2. **Read the evidence.** The full error, the stack, the failing assertion and its values.
   Fix the environment first if the failure is in the tooling, not in the code.
3. **Narrow.** Halve the search space: last known good state, smallest failing input, the
   one component that changes the outcome.
4. **One hypothesis.** State what you expect to observe if it is true. Check that, and only
   that.
5. **Fix the cause** at the place where the wrong decision is made, and keep the reproducing
   test as a regression test.

## Stop conditions

- The same error after two different fixes: your model of the problem is wrong. Go back to
  step 2 instead of trying a third variation.
- The fix needs to touch files outside the task scope: report it, do not widen the scope.
- A verifier is unavailable: that is not a pass. Report it as not verified.

## Verify

- The reproducing test fails before the fix and passes after it.
- No other required check regressed.
