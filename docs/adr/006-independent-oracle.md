# ADR-006 — Oráculo independiente, políticas protegidas y evidencia ligada al candidato

**Estado:** aceptado · **Fecha:** 2026-12-01 · **Especificación:** §6, §7, K-04, K-05, K-06

## Decisión

- **El veredicto lo produce el motor de verificación**, a partir de códigos de salida y
  digests observados. Ninguna verificación consulta a un modelo y nada de lo que el candidato
  diga de sí mismo cuenta como evidencia.
- **Lo que juzga a un cambio vive fuera del repositorio.** La especificación aprobada, el
  perfil de calidad aprobado y la evidencia se guardan en el estado de HDP. Editar
  `.harness/quality.yaml` o los tests protegidos dentro del repositorio no cambia lo que se
  comprueba: lo hace fallar.
  - Perfil de calidad: se ejecuta la copia aprobada. Si el archivo del repositorio difiere,
    la verificación falla en G0 sin ejecutar ningún comando.
  - Tests de aceptación (`protectedPaths`): su contenido queda fijado al aprobar la
    especificación. Modificarlos, borrarlos o añadir otros bajo esa ruta falla en `TEST-004`.
  - Solo un usuario puede aprobar una especificación o un perfil; la capa del kernel se lo
    niega a cualquier agente.
- **La evidencia se liga al contenido exacto evaluado**: el candidato se copia a un
  directorio desechable, se calcula el digest de esa copia y los checks corren sobre ella.
  La evidencia deja de ser vigente si cambia el contenido, la especificación, el perfil
  aprobado o la versión de políticas.
- **Tres resultados, no dos**: `passed`, `failed` y `error`. Un check obligatorio que no se
  pudo evaluar (herramienta ausente, tiempo agotado, sin perfil aprobado, criterio sin check
  que lo cubra) da `error`: no verificado. Nunca cuenta como aprobado.
- **Verificación según riesgo**: cada check declara desde qué riesgo es exigible. Por debajo
  queda `not-applicable` con el motivo, y no aporta evidencia a ningún criterio.
- **Ratchet de legado**: un check puede comparar una métrica con la del commit base. La deuda
  heredada no bloquea; aumentarla sí.

## Consecuencias

- Cada cambio de especificación es una versión nueva y la evidencia anterior deja de aplicar.
- El alcance de repositorios de una tarea no se puede cambiar; se crea otra tarea.
- Los cambios se miden contra el commit registrado al aprobar la especificación, así que un
  agente que haga commits no esconde lo que tocó.
