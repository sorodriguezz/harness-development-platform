# TypeScript type system

## Structural typing

Types are compatible by shape, not by name. Two unrelated types with the same members are
interchangeable; brand a type when identity matters (an id that must not be mixed with
another id).

## Narrowing and unions

A discriminated union has a literal field that tells its cases apart. Control flow narrows
the type in each branch. An exhaustiveness check (`const never: never = value`) turns a
missing case into a compile error.

## Types do not exist at runtime

Type annotations are erased. Data that enters the program (requests, files, environment,
database rows) has the type you checked at runtime, not the type you declared. Validate
with a schema and derive the static type from it.

## Erasable syntax

When sources run without a build step, only syntax that can be removed is allowed: no
`enum`, no `namespace`, no parameter properties. Imports of types use `import type`.
