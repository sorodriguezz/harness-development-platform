# ADR-014 — Complejidad (T), alcance (R) y riesgo como dimensiones independientes

**Estado:** aceptado; umbrales por calibrar · **Fecha:** 2026-12-01 · **Especificación:** §13.2, §13.3, §16.7

## Decisión

- La clasificación por defecto es determinista (reglas sobre el objetivo y el alcance
  declarado) y no consume inferencias. Una tarea T0 no admite ninguna llamada a modelo.
- R se deriva de los conjuntos independientes `read` / `write` / `verify`; la cantidad de
  repositorios no eleva T.
- El riesgo se calcula aparte: un cambio pequeño sobre autorización es de alto riesgo.
- El refinamiento con modelo (`tasks.classification.modelAssist`) está desactivado por
  defecto. Si se activa, solo se usa por debajo del umbral de confianza, se paga de un
  presupuesto provisional creado antes de la llamada, nunca produce T0 y nunca rebaja el
  riesgo establecido por las reglas.
- Presupuesto de una tarea: `--max-tokens` si se indica; si no, los tokens iniciales del tier
  con su tope como techo. Subir hasta el techo es reasignación; superarlo exige autorización
  explícita. T6 exige un presupuesto global aprobado.

## Límites conocidos

- Sin grafo de sistema (MVP 3), los consumidores fuera del alcance declarado son desconocidos
  y así se reporta en `unknownDependencies`; R2 depende de lo que el usuario declare.
- Las reglas de categoría son heurísticas por palabras clave en español e inglés. La
  confianza se registra y no se trata como verdad.
- Los valores por tier son los de partida de §13.3, no mediciones.
