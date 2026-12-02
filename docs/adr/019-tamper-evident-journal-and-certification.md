# ADR-019 — El journal es una cadena de hashes, y certificar es que los 15 controles pasen

**Estado:** aceptado · **Fecha:** 2026-12-02 · **Especificación:** §18.5, K-01 · **Decisiones:** D-40, D-42

## Contexto

El journal era de solo adición por triggers de SQLite. Quien es dueño del archivo puede
quitar un trigger y reescribir un evento sin dejar rastro. Una instalación por defecto
tampoco podía certificarse: el sandbox de proceso no es una frontera.

## Decisión

1. **Cada evento lleva el hash del anterior y el suyo.** Leer el último hash y escribir el
   siguiente ocurre bajo el bloqueo de escritura, así que dos procesos no encadenan al mismo
   evento. La auditoría recorre el journal recalculando cada hash.
2. **Una cadena sola no prueba nada frente a quien puede reescribirla entera.** Por eso se
   compara con algo que esté fuera de su alcance: las copias del estado
   (`hdp maintenance backup`) y anclas `SECUENCIA:HASH` que una persona guarda en otro sitio
   (`hdp audit system --anchor`). Sin copia ni ancla el control AUD-11 queda «no
   verificable», no «pasa».
3. **No se firma con una clave.** Una clave guardada en la misma máquina la tiene quien
   puede reescribir el journal; no añade nada a la comparación con copias y anclas.
4. **Certificar es que los 15 controles pasen**, sin excepciones configurables. Un control
   «no verificable» impide certificar igual que uno fallido.
5. **`hdp maintenance restore`** verifica la copia antes de usarla y guarda lo que reemplaza.
6. **Un harness que ya no es el del disco no actúa.** Tareas, runs, verificación y
   herramientas se niegan si `harness.yaml` cambió o si el harness se desvió de
   `harness.lock`.

## Evidencia

`core/state/journal.test.ts` (un evento cambiado aunque se recalcule su hash, uno borrado,
varios procesos escribiendo a la vez) y `tests/adversarial/meta-harness.test.ts` (un journal
reescrito desde un evento en adelante se detecta por la copia del estado o por un ancla). En macOS, una
instalación por defecto:

```
hdp audit system                       NOT-CERTIFIED: 13 passed, 2 not verifiable
hdp harness build && hdp audit system  NOT-CERTIFIED: 14 passed, 1 not verifiable
hdp maintenance backup && hdp audit system   CERTIFIED: 15 passed
```

## Límites

- Certificar dice que el estado es coherente con los invariantes del kernel; no dice que el
  código que se produjo sea correcto.
- Con un proveedor `monitored` consentido AUD-03 queda «no verificable».
- En una plataforma sin sandbox del sistema operativo ni contenedor, AUD-09 queda «no
  verificable» (ADR-016).
