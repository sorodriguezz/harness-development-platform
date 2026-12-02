# ADR-012 — System Change Sets: saga, matriz de compatibilidad y entrega sin fusión

**Estado:** aceptado para MVP 8 · **Fecha:** 2026-12-01 · **Especificación:** §16, §23.2 (MVP 8), ADR-012, ADR-013

## Decisión

1. **No se finge atomicidad entre repositorios.** Un cambio de sistema es un *change set* con
   una operación por efecto (`branch.push`, `change.create`), cada una con su estado
   (`pending → executing → applied | failed | uncertain → compensated`), su clave de
   idempotencia y la base que esperaba encontrar. El change set tiene revisión (CAS) y lease.
2. **La intención se registra antes del efecto.** Si el proceso muere entre ambos, la
   operación queda `executing` y al volver se trata como `uncertain`: se consulta al host por
   la clave de idempotencia y por el commit de la rama antes de decidir. Nunca se repite un
   efecto cuyo resultado se desconoce.
3. **Concurrencia optimista sobre las ramas objetivo.** Antes de cada operación se comprueba
   que la rama objetivo sigue en el commit sobre el que se verificó. Si se movió, el change set
   se bloquea y la evidencia queda obsoleta; no se fuerza ni se rebasa.
4. **El orden lo da el grafo, no un modelo.** El DAG se deriva de las relaciones y contratos
   conocidos: contrato primero, proveedor antes que consumidor, integración al final. Un ciclo
   se agrupa en un único nodo coordinado y se reporta. El plan de un run multi-repositorio
   sale de ese DAG con cero inferencias; las tareas pequeñas usan un solo agente para todos
   los repositorios y las de un repositorio no pasan por coordinación.
5. **La compatibilidad es una matriz, y `unknown` no es `passed`.** Para cada contrato que
   cambia se clasifica el diff (breaking / non-breaking / unknown) y se cruza cada consumidor
   conocido con la versión anterior y la candidata. Un consumidor cuyo uso no se puede
   establecer bloquea hasta que una persona lo reconoce explícitamente.
6. **La evidencia de sistema está ligada a la composición exacta.** El `compositionDigest`
   cubre commit, árbol y rama objetivo de cada repositorio. Un cambio en cualquiera, en el
   perfil de integración o en la especificación invalida la evidencia y la aprobación.
7. **La integración decide el éxito global.** Verificaciones locales en verde no bastan: si un
   check de integración falla, no se puede ejecutar o falta, el change set no llega a
   `verified`. Los comandos de integración los aprueba una persona; un agente no puede.
8. **HDP propone, no fusiona ni despliega** (ADR-013). `repository.merge` y
   `repository.deploy` están vedados a agentes y ningún caso de uso los implementa. La
   compensación solo retira lo que HDP propuso y solo si sigue siendo lo que HDP dejó.
9. **Expand → migrate → contract** es una estrategia del change set: `expand` no admite
   cambios incompatibles, `contract` exige que no queden consumidores de lo que se retira.

## Evidencia

`tests/e2e/coordination.test.ts` (27 casos, incluido `kill -9` durante la creación de un PR),
`execution/scheduler/scheduler.test.ts`, `systems/coordination/coordination.test.ts` y
`systems/contract-compatibility/compatibility.test.ts`.

## Consecuencias y pendientes

- El host de cambios es local: ramas en el repositorio registrado y PR como registros en el
  directorio de estado. Un adaptador de GitHub/GitLab necesita credenciales y decisión (D-16).
- El entorno de integración compone árboles de archivos; no levanta servicios (D-18, L-69).
- Solo OpenAPI tiene comparador, y cubre un subconjunto (D-19, L-66 a L-68).
- Una rama objetivo que avanza obliga a rehacer la tarea; no hay rebase asistido (L-70).
- Una sola aprobación por composición, sin dueños por repositorio (D-17).
