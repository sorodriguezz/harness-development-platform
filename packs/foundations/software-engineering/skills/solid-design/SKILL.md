---
name: solid-design
description: Decide where a responsibility belongs and how modules depend on each other - cohesion, substitution, focused interfaces, dependency direction. Use when adding or reshaping classes, modules or their boundaries.
---

# Design with SOLID, in context

Purpose: a change in one requirement touches one place, and stable code does not depend on
volatile code. Each principle is a tool for that purpose, not a rule to satisfy.

## Decide

- **Responsibility.** Group what changes for the same reason. Separate what changes for
  different reasons or different stakeholders.
- **Extension.** Add a seam where variation already exists or is certain. One concrete case
  is not a reason for a strategy or a plugin point.
- **Substitution.** A subtype honours the contract of its supertype: same preconditions or
  weaker, same guarantees or stronger. If callers must check the concrete type, it is broken.
- **Interfaces.** Shape an interface by what one client needs. A client should not depend on
  methods it never calls.
- **Dependency direction.** Domain and policy do not import frameworks, I/O or drivers.
  Depend on an abstraction only when there are two implementations or a boundary to protect.

## Counter-examples

- An interface per class, with a single implementation and no boundary behind it.
- A base class introduced to share three lines.
- "Flexible" configuration for behaviour that has exactly one value.

## Verify

- Architecture checks of the profile pass: no new cycle, no forbidden import.
- The change touches few modules. If it fans out, a responsibility is misplaced.
- You can state in one sentence what each new unit is responsible for.
