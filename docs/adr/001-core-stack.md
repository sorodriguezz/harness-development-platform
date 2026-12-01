# ADR-001 — Núcleo TypeScript sobre Node.js, sin build y con dependencias mínimas

**Estado:** aceptado para MVP 1 · **Fecha:** 2026-12-01 · **Especificación:** §20.3, §25.1

## Decisión

- Un solo paquete, monolito modular, con las carpetas de §20.1 que el MVP activo usa.
- Node.js 26 ejecuta los fuentes TypeScript directamente. Solo sintaxis borrable
  (`erasableSyntaxOnly`); `tsc --noEmit` comprueba tipos. El caché de compilación de Node
  deja el arranque del CLI en torno a 0,3 s.
- Dependencias de runtime: `yaml` y `zod`. Desarrollo: `typescript`, `@types/node`,
  `@biomejs/biome`, `fast-check`.

## Desviaciones respecto al stack propuesto en §20.3

| Propuesto | Usado | Motivo |
|---|---|---|
| Commander | `node:util.parseArgs` | Suficiente para el CLI actual; cero dependencias |
| Vitest | `node:test` | Incluido en Node, ejecuta TypeScript nativo |
| ESLint | Biome | Una sola herramienta para formato y lint |
| dependency-cruiser | `tests/architecture/boundaries.test.ts` | Entra con los Quality Gates del MVP 2, cuando sea parte del producto |

Son reversibles: ninguna afecta a contratos ni a datos persistidos.

## Verificación al instalar (2026-12-01)

`pnpm audit` sin vulnerabilidades conocidas. Licencias: MIT, ISC, Apache-2.0.
Versiones resueltas en `pnpm-lock.yaml`.
