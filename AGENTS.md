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
- Dirección de dependencias: `core` no importa nada de fuera; `systems`, `economics`,
  `engineering`, `execution`, `learning` y `adapters` solo importan `core`;
  `platform/harness-factory` es el único que conoce adaptadores concretos.
  `tests/architecture/boundaries.test.ts` lo hace cumplir.
- Toda llamada a un modelo pasa por `InferenceGateway`. No invocar un proveedor directamente.
- Las reglas viven en la capa de casos de uso (`platform/harness-factory/`, un archivo por
  área) o más abajo, nunca en un comando del CLI (`apps/cli/commands/`).
- El veredicto de una verificación sale del motor (`engineering/verification`), a partir de
  códigos de salida y digests. Nunca de lo que diga un agente o un modelo.
- Las pruebas van junto al código (`*.test.ts`); las de extremo a extremo y adversariales en
  `tests/`. Usan el proveedor `native-governed`, `tests/support/fake-claude.ts` o
  `tests/support/fake-codex.ts`. Ninguna prueba llama a un modelo real ni a la red.
- La inferencia real pasa por los CLI con suscripción (`claude`, `codex`). No añadir
  proveedores por clave de API: el responsable del proyecto no los usa.
- No crear carpetas, stubs ni tablas para capacidades que el MVP activo no ejecuta y prueba.

## Registro de pendientes

Los límites conocidos, las mejoras propuestas y las decisiones que debe tomar el responsable
del proyecto se acumulan en `docs/backlog.md`. El estado de cada entregable está en
`docs/status.md`. Actualizar ambos al cerrar cada incremento.

## Al terminar un cambio

Un MVP se declara verificado solo si su Definition of Done (sección 23.2 de la
especificación) pasa como pruebas. No debilitar una prueba para hacerla pasar; si un control
no se puede cumplir, reportarlo como pendiente.
