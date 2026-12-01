# ADR-003 — SQLite transaccional como fuente de verdad del estado

**Estado:** aceptado para MVP 1; medir escala y concurrencia · **Fecha:** 2026-12-01 · **Especificación:** §4.3

## Decisión

- `node:sqlite` (incluido en Node), modo WAL, `foreign_keys`, `synchronous = FULL`,
  `busy_timeout` de 10 s.
- Toda secuencia comprobar-y-escribir del ledger corre en una transacción `BEGIN IMMEDIATE`,
  de modo que procesos concurrentes se serializan en lugar de fallar.
- Los eventos de dominio son append-only: triggers impiden `UPDATE` y `DELETE`.
- Un cambio de estado y su evento se confirman en la misma transacción.
- Migraciones incrementales; solo existen las tablas que el MVP activo ejercita.

## Evidencia

- 8 procesos compitiendo por un presupuesto nunca superan el límite
  (`tests/adversarial/admission.test.ts`).
- Un proceso muerto con `kill -9` a mitad de una inferencia deja su reserva como `uncertain`
  al siguiente arranque, una sola vez.

## Pendiente

Medir contención con muchas tareas simultáneas y tamaño del journal. La persistencia queda
detrás de `core/state`; PostgreSQL sería un adaptador, no un cambio de contratos.
