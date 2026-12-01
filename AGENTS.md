# AGENTS.md

HDP es un monolito modular en TypeScript que Node 26 ejecuta directamente, sin build.
La especificación normativa es `docs/design/HDP_v9.0_Master_Specification.md`; las decisiones
tomadas al implementarla están en `docs/adr/`.

## Comandos

```bash
pnpm check                      # tsc --noEmit + biome
pnpm test                       # toda la suite; no gasta tokens
node --test ruta/al/archivo.test.ts
node apps/cli/main.ts --help
```

## Reglas del código

- Solo sintaxis TypeScript borrable: sin `enum`, `namespace` ni parameter properties.
  Los imports relativos llevan extensión `.ts`.
- Cada módulo (`core/contracts`, `economics/budget`, …) se consume por su `index.ts`.
- Dirección de dependencias: `core` no importa nada de fuera; `systems`, `economics` y
  `adapters` solo importan `core`; `platform/harness-factory` es el único que conoce
  adaptadores concretos. `tests/architecture/boundaries.test.ts` lo hace cumplir.
- Toda llamada a un modelo pasa por `InferenceGateway`. No invocar un proveedor directamente.
- Las reglas viven en la capa de casos de uso (`platform/harness-factory/harness.ts`) o más
  abajo, nunca en un comando del CLI.
- Las pruebas van junto al código (`*.test.ts`); las de extremo a extremo y adversariales en
  `tests/`. Usan el proveedor `native-governed` o `tests/support/fake-claude.ts`.
- No crear carpetas, stubs ni tablas para capacidades que el MVP activo no ejecuta y prueba.

## Al terminar un cambio

Un MVP se declara verificado solo si su Definition of Done (sección 23.2 de la
especificación) pasa como pruebas. No debilitar una prueba para hacerla pasar; si un control
no se puede cumplir, reportarlo como pendiente.
