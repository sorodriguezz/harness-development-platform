# ADR-010 — Aprendizaje fuera de línea y acotado; una skill se promueve por una evaluación independiente

**Estado:** aceptado para MVP 11 · **Fecha:** 2026-12-02 · **Especificación:** §11.1–§11.5, §17.10, §22.7, §23.2 (MVP 11), ADR-010, ADR-015

## Decisión

1. **Nada se aprende durante la tarea de un desarrollador.** Recolectar experiencias,
   construir el dataset, proponer un texto, evaluarlo y promoverlo son pasos de un pipeline
   aparte (`hdp learning …`, `hdp skill …`) que una persona lanza. Ninguno ocurre dentro de
   `hdp run`.
2. **Aprender de un repositorio requiere permiso explícito, y el permiso tiene alcance.**
   `hdp learning allow <repo>` deja lo aprendido dentro del repositorio; `--share system` lo
   deja usar en su sistema. Una skill de todo el workspace solo aprende de repositorios que
   comparten con su sistema; una skill escrita para ciertos repositorios, de esos. Sin
   permiso, un run no se recolecta. Revocar deja de usar lo recolectado.
3. **Una experiencia es un registro de memoria con procedencia.** Sale de un run terminado y
   de su evidencia, vive en el namespace `repository:<id>` (o `system:<id>` si la tarea abarca
   varios repositorios que comparten con un mismo sistema) y nunca cruza de namespace sola.
   Lo que parece una credencial se elimina y el registro queda en cuarentena, fuera de uso.
4. **El conjunto de evaluación se aparta antes de escribir el candidato y queda fijado en
   él.** Los escenarios (repositorios + digest de la especificación) se reparten de forma
   determinista entre entrenamiento, validación y holdout; el holdout se llena primero. El
   reparto se guarda en el registro del candidato: experiencias posteriores no pueden mover
   un escenario de entrenamiento a evaluación. Sin escenarios suficientes no hay candidato.
5. **El optimizador solo ve entrenamiento y solo puede proponer el cuerpo de la skill.** No
   recibe escenarios de holdout ni de repositorios sin permiso. Lo que devuelve se rechaza si
   trae frontmatter, bloques de archivo, algo con forma de manifiesto, una credencial, un
   bloque protegido cambiado o añadido, más tokens que el límite de activación, o el mismo
   texto que ya existe (también si ya fue una versión anterior, con otro número). No puede
   tocar políticas, perfiles de calidad, casos de aceptación ni la identidad de la skill.
6. **El beneficio lo decide el motor de verificación, por repetición.** Cada escenario
   apartado se ejecuta dos veces —con la versión instalada y con el candidato— como una
   tarea nueva con la especificación original, fijada a los commits exactos del run original
   (el oráculo protegido se lee de ese commit), en una copia aislada, sin aplicar nada a un
   árbol de trabajo. El veredicto de cada repetición es el del motor.
7. **Reglas de decisión.** Una regresión (un escenario o una política obligatoria que pasaba
   con la versión instalada y no con el candidato) rechaza, ahorre lo que ahorre. Un
   candidato escrito para versiones de una tecnología que ya no se usan se rechaza sin
   repetir nada. Más escenarios verificados en holdout es elegible; los mismos con al menos
   `minTokenSaving` (10 %) menos tokens también; lo demás se rechaza como «sin beneficio
   medido». Una repetición que no se pudo completar (proveedor, presupuesto, precondiciones
   de la verificación que ya no se cumplen) hace la evaluación **inconclusa**: no es un
   veredicto contra el candidato. Se informa el intervalo de Wilson del 95 %.
8. **Promover es de una persona y exige una evaluación que siga siendo cierta.** `skill
   promote` (prohibido a agentes por el kernel) requiere un candidato elegible cuya
   evaluación corresponda al mismo texto, contra la versión instalada ahora, con las mismas
   políticas y perfiles aprobados, el mismo proveedor y modelo, y las versiones de
   tecnología en uso. Si algo de eso cambió, se rechaza y hay que evaluar de nuevo. Se
   instala exactamente lo evaluado y `harness.lock`, si existe y está al día, se reconstruye.
9. **Rollback restaura los archivos exactos.** Cada versión que fue candidata, promovida o
   reemplazada se conserva con su texto. `skill rollback --reason` vuelve a la versión que la
   promoción reemplazó; la retirada queda `deprecated` con el motivo y no se vuelve a
   proponer.
10. **El pipeline tiene su propio presupuesto.** Las tareas de optimización y de repetición
    se pagan de `skills.optimization.trainingBudget.maxTokens`, además de su presupuesto de
    tarea. Agotado, la optimización no llama al modelo y la evaluación queda inconclusa. Las
    tareas de los desarrolladores no se pagan de ahí, y una repetición no es una experiencia.
11. **Lo aprendido caduca por hechos, no por tiempo.** Skills y registros de memoria declaran
    de qué dependen (tecnología con rango de versiones, fuente de knowledge). `hdp knowledge
    refresh` compara lo observado (lockfiles de repositorios legibles, digest de documentos)
    con la vez anterior, sin modelo, y solo toca lo que depende de un hecho que cambió: una
    skill cuyo rango ya no usa nadie queda `stale` y no se carga; si aún vale para algún
    repositorio sigue activa allí y se excluye, por tarea, donde no vale; una versión nueva
    dentro del rango y no evaluada se informa como `revalidate`.
12. **La memoria se lee por namespace.** Una búsqueda devuelve registros verificados de los
    namespaces de la tarea (tarea, sus repositorios, sus sistemas, el usuario, global) o de
    los que se nombran; leer o escribir la memoria de un repositorio exige poder leer el
    repositorio. Un registro no se verifica sin una fuente. Ampliar su alcance es una
    decisión de una persona y está limitado por su clasificación.

## Consecuencias

- **SkillOpt no está integrado.** Existe el puerto `SkillOptimizer` y un optimizador propio
  (`reflective`: una propuesta a partir de las experiencias de entrenamiento, a través del
  `InferenceGateway`). Integrar SkillOpt exige un entorno Python y validar su contrato; queda
  como decisión (D-32). El DoD pide demostrar el beneficio con la evaluación, y eso es lo que
  se prueba; no se afirma nada sobre SkillOpt.
- Todas las pruebas usan el proveedor determinista guionizado. No se ha ejecutado el
  pipeline con un modelo real: hacerlo enviaría al proveedor texto de experiencias y
  gastaría suscripción (D-34).
- Con pocos escenarios la incertidumbre es grande (2 de 2 verificados da un intervalo de
  0,34–1) y cada escenario se repite una sola vez por variante. Se muestra; no se exige un
  mínimo estadístico más allá de `minHoldout` (L-113, D-35).
- La memoria se consulta, no se inyecta todavía en el contexto de las tareas (L-110).
- Cuando cambia el perfil de calidad aprobado, los escenarios anteriores dejan de poder
  medirse y hacen falta experiencias nuevas (L-120).
