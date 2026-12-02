# ADR-011 — Conocimiento tecnológico como evidencia con fuente y vigencia

**Estado:** aceptado para MVP 4 · **Fecha:** 2026-12-01 · **Especificación:** §15, K-11

## Decisión

- **No existe el estado «seguro».** Una versión está `affected`, `no-known-vulnerabilities`,
  `unknown` o `stale`. Fuente caída, evidencia vencida o ecosistema no legible nunca se leen
  como «sin vulnerabilidades».
- **Falla cerrado.** La admisión tiene tres resultados: `admitted`, `rejected` (la evidencia
  dice que no) y `blocked` (falta la evidencia para decidir). Solo `admitted` deja pasar.
- **Todo es determinista y sin modelo**: inventario, selección de versión, admisión y escaneo.
- **La última versión no es la mejor por defecto.** Se recomienda la más nueva que sea
  estable, no deprecada, compatible con el runtime, publicada hace suficiente tiempo
  (3/7/14 días según el tamaño del cambio) y sin vulnerabilidades conocidas. Un cambio de
  versión mayor se reporta como migración aparte.
- **El control no depende de interceptar comandos.** `hdp verify` compara las dependencias
  del candidato con las de su commit base; cada versión añadida o cambiada necesita una
  admisión vigente. Da igual qué herramienta modificó los archivos.
- **Una admisión vence con su evidencia de seguridad** (por defecto 2 horas).
- **Privacidad:** el modo por defecto es `offline`. En `online` se envía solo el nombre del
  paquete; los nombres bajo `privateScopes` nunca van a una fuente pública.
- **La autoridad sobre si una API existe es el código instalado.** Documentación de otra
  versión no se presenta como evidencia exacta.

## Evidencia

Los adaptadores de npm y OSV tienen pruebas de contrato sobre respuestas reales capturadas el
2026-12-01 y se comprobaron en vivo con paquetes públicos. La prueba del inventario lee el
`pnpm-lock.yaml` de este mismo repositorio (formato multi-documento de pnpm 12).
