# ADR-015 — Un cambio al harness se instala por una evaluación independiente sobre escenarios apartados

**Estado:** aceptado para MVP 12 · **Fecha:** 2026-12-02 · **Especificación:** §18, §22, §23.2 (MVP 12), ADR-015

## Decisión

1. **Un candidato es un cambio a `harness.yaml`, y nada más.** Un experimento declara una
   hipótesis, el componente que toca y un parche de configuración (`hdp experiment create`), o
   nombra una ablation conocida (`hdp experiment ablate`). No cambia código, packs, skills ni
   políticas: eso tiene sus propios caminos (extensiones, MVP 9; skills, MVP 11).
2. **Un experimento no puede cambiar lo que lo juzga.** Un parche que toca `metaHarness` o
   `skills.optimization` se rechaza al registrarlo; uno que no valida como configuración, o
   que resuelve a la misma configuración que ya está en uso, también.
3. **Los escenarios que deciden se apartan al registrar.** Son las experiencias verificadas
   de repositorios con permiso de aprendizaje (las mismas del MVP 11). Se reparten de forma
   determinista (semilla, `holdoutRatio`, `minHoldout`) entre desarrollo y holdout, y el
   reparto queda en el registro del experimento. Sin escenarios suficientes no hay
   experimento. Si se revoca el permiso de aprendizaje, el experimento deja de poder medirse.
4. **Cada configuración se mide como un harness aparte sobre el mismo estado.** El brazo de
   la configuración en uso y el del candidato repiten cada escenario como una tarea nueva,
   desde los commits exactos del run original, en copias, sin aplicar nada. El veredicto de
   cada repetición es el del motor de verificación. Un brazo no puede registrar, medir,
   promover ni revertir.
5. **El experimento tiene presupuesto propio.** Las repeticiones se pagan de
   `metaHarness.experiments.budget`, no del presupuesto con que aprenden las skills ni del de
   las tareas de los desarrolladores. Agotado, el resultado es inconcluso.
6. **Canario.** Los primeros `canaryScenarios` se repiten antes que el resto; una regresión
   ahí detiene el experimento y lo demás queda como no medido.
7. **Reglas de decisión, en este orden.**
   - Relajar un control (modo de presupuesto, aislamiento, aprobaciones, etc.) es una
     regresión de seguridad estructural: se rechaza sin repetir nada.
   - Una regresión rechaza, ahorre lo que ahorre: de **calidad** (un escenario verificado con
     la configuración en uso y no con el candidato, o una política obligatoria que deja de
     pasar), de **seguridad** (el agente intenta más cambios que el harness tuvo que rechazar)
     o de **contabilidad** (uso incierto, más cargado que lo permitido, presupuesto bloqueado).
   - Una repetición que no se pudo completar, o un escenario que no se puede medir con la
     configuración en uso, deja el resultado **inconcluso**. No es un veredicto.
   - Más escenarios verificados es elegible; los mismos con al menos `minTokenSaving` menos
     tokens también. Lo demás se rechaza como «sin beneficio medido».
8. **Se informa la incertidumbre y los recursos.** Intervalo de Wilson del 95 % de la tasa de
   éxito de cada brazo, diferencia media de tokens por escenario con intervalo bootstrap
   pareado, tokens, llamadas y duración por brazo.
9. **Solo el holdout sostiene una promoción.** Un resultado sobre los escenarios de
   desarrollo informa y no cambia el estado del experimento.
10. **Promover es de una persona y exige un resultado que siga siendo cierto.**
    `harness.promote` está prohibido a agentes por el kernel. Se exige un resultado elegible
    sobre el holdout cuyo candidato, configuración base, políticas, perfiles aprobados,
    extensiones, proveedor y modelo sean los de ahora. Un comentario en el archivo no lo
    invalida; un ajuste sí. Se escribe exactamente la configuración medida, conservando
    comentarios y forma del archivo, y `harness.lock`, si existía y estaba al día, se
    reconstruye con un harness recién abierto.
11. **Rollback restaura el texto exacto.** Cada versión instalada por una promoción guarda el
    texto que reemplazó (o que no había archivo). `hdp harness rollback --reason` vuelve a
    él; solo desde la versión que está en uso y solo si el archivo no se editó a mano después.
    Lo retirado queda en el registro con el motivo y el experimento no se vuelve a medir.
12. **Evaluación longitudinal.** Un experimento promovido se puede volver a medir: compara lo
    instalado con lo que reemplazó. Si aparece una regresión, se recomienda el rollback. No
    se ejecuta solo.
13. **Simplificación.** Una ablation elegible —nada se pierde sin el mecanismo, y cuesta
    menos— se lista como simplificación que una persona puede promover.
14. **Un harness ya abierto no actúa sobre un archivo que cambió.** Tras promover, revertir o
    editar `harness.yaml`, medir, promover y revertir exigen abrir el harness de nuevo.
15. **Incidentes.** Un informe de producción se guarda sin credenciales; el check que propone
    no se puede redactar y se rechaza si trae una. Reproducir es ejecutar ese check en una
    copia desechable, en el sandbox: lo decide el código de salida. La tarea de corrección se
    crea cuando el check ya está en un commit, y lo protege; el fix se verifica con ese mismo
    check, sin cambios.
16. **La auditoría no certifica lo que no puede comprobar.** `hdp audit system` evalúa 15
    controles desde el estado (ledger, journal, evidencia, lockfile, sandbox). Un control que
    no se puede comprobar queda `not-verifiable`, y una instalación con uno no se informa
    como certificada. Cada control que no pasa dice qué haría una persona.

## Consecuencias

- **Nada se actualiza solo.** No hay ningún camino por el que un experimento, una ablation,
  una medición longitudinal o un hallazgo de mantenimiento cambien `harness.yaml`: todos
  terminan en una recomendación con el comando que una persona ejecutaría.
- **Una instalación por defecto termina `not-certified`.** Sin `harness.lock` y con el
  sandbox de proceso, dos controles no son verificables. Qué se exige para certificar es una
  decisión pendiente (D-40).
- **Todas las cifras son del proveedor determinista.** Con él la diferencia de tokens es
  idéntica en cada escenario y el intervalo bootstrap es degenerado; con un modelo real, una
  repetición por escenario no separa ruido de efecto (L-126, M-53, D-37).
- **Un experimento solo ve lo que la configuración expresa.** Presupuestos por tier no se
  pueden medir así: cada repetición recibe el presupuesto de la tarea original (L-127).
- **No hay optimizador que proponga candidatos.** DSPy, GEPA y ACE no están integrados
  (D-41): los candidatos los escribe una persona o son ablations.
- **Los adaptadores externos no existen.** Los incidentes se importan desde un archivo; no
  hay adaptador de plataformas de incidentes, OpenTelemetry ni Prometheus (D-36).
- El journal es append-only por triggers de la base de datos y no está firmado: quien es
  dueño del archivo puede quitar el trigger. La auditoría detecta un hueco en la secuencia,
  no una reescritura cuidadosa (L-130, M-57).

## Alternativas descartadas

- **Promover automáticamente un resultado elegible.** La especificación lo prohíbe de forma
  explícita, y un resultado sobre 2 escenarios no lo justificaría aunque no lo prohibiera.
- **Medir el candidato en el árbol de trabajo o instalándolo de forma temporal.** Un fallo a
  mitad dejaría al usuario con una configuración que nadie aprobó.
- **Usar las tareas del benchmark de eficiencia como holdout.** Son públicas y fijas: un
  candidato podría ajustarse a ellas. Los escenarios salen del trabajo real del workspace.
- **Añadir el check de un incidente al perfil de calidad de forma automática.** Los comandos
  del perfil los aprueba una persona; el check se deja para revisión y commit (L-128, M-55).

## Ampliación (2026-12-02): repetir antes de creer

Decisiones D-35, D-39 y D-04.

- Cada escenario se repite las veces configuradas (`metaHarness.experiments.repetitions`,
  `skills.optimization.repetitions`; 1 por defecto, hasta 20).
- Un candidato regresa donde se verifica menos veces que la configuración en uso en un mismo
  escenario. Las diferencias de tokens se emparejan repetición a repetición. El intervalo de
  la tasa de éxito es sobre escenarios, no sobre repeticiones: repetir no fabrica muestra.
- Cada proveedor declara si es determinista. Con uno que no lo es, menos de 3 repeticiones
  dejan **inconclusa** una comparación favorable: lo visto se registra y nada queda
  esperando a una persona. Una regresión sí se cree con una sola repetición.
- Un experimento que cambia `tasks.tiers` da a cada brazo el presupuesto de su propia
  configuración; antes ambos recibían el de la tarea original y no medía nada.
- Un candidato que solo hace más estricto un control, sin perder nada, es elegible.
- Con `governance.separationOfDuties` promueve alguien distinto de quien escribió y midió
  el candidato (ADR-020).

