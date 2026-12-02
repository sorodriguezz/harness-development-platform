---
name: typescript-types
description: Use the TypeScript type system to make wrong states unrepresentable - narrowing, discriminated unions, validation at boundaries, no unchecked casts. Use when changing types or code that crosses a trust boundary.
---

# TypeScript types

Purpose: types are checked only inside the program. They describe data; they do not make
data from outside true.

## Do

- Model alternatives as a discriminated union and handle each case; add an exhaustiveness
  check so that a new case fails to compile where it is not handled.
- Validate at the boundary (HTTP, file, environment, database row) with a runtime schema,
  and derive the static type from it. Inside, trust the type.
- Narrow with control flow (`in`, `typeof`, a type guard) instead of asserting.
- Prefer `unknown` to `any` for what you have not checked. Keep `strict` on.
- Follow the module system the project uses: file extensions in imports, type-only imports,
  and no syntax the runtime cannot erase when sources run without a build.

## Do not

- Silence an error with `as`, `!` or `@ts-ignore` to make a change compile.
- Widen a type to `string` or `any` because a caller passes something else: fix the caller
  or model the difference.
- Duplicate a type by hand when it can be inferred from the value or the schema.

## Verify

The type checker passes with no new suppressions, and a test feeds the boundary an invalid
value and sees it rejected.
