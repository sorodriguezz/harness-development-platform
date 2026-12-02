---
name: clean-code
description: Make changed code easy to read and safe to modify - domain names, small cohesive units, explicit dependencies, no dead code. Use when writing or modifying code.
---

# Clean code

Purpose: the next reader understands the change and can modify it without fear.
Apply it to the code you touch. Do not reformat or rename what the task does not need.

## Do

- Name things for what they mean in the domain, not for how they are built.
- Keep a function at one level of abstraction. Split it when it mixes policy with detail.
- Make side effects and dependencies visible in the signature. No hidden global state.
- Delete code the change makes unreachable. Do not leave it commented out.
- Remove duplication of _knowledge_: one rule, one place. Two blocks that look alike but
  encode different rules are not duplication.
- Handle errors where there is enough context to act on them. Never swallow one silently.

## Do not

- Split a function only because it is long, or add an interface nobody else implements.
- Add a layer, factory or option "in case it is needed later".
- Write a comment that repeats the code. Explain why, or a constraint the code cannot show.
- Mix a behaviour change with unrelated cleanup in the same change.

## Verify

- The change reads top to bottom without jumping around to understand it.
- Complexity and duplication checks of the project's quality profile pass on changed code.
- Behaviour is unchanged where it was not meant to change: existing tests still pass.
