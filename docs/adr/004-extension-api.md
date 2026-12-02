# ADR-004 — Extension API: packs declarativos, plugins aislados y capas con autoridad

**Estado:** aceptado para MVP 9 · **Fecha:** 2026-12-02 · **Especificación:** §7, §12, §19, §23.2 (MVP 9), ADR-004, ADR-007

## Decisión

1. **El núcleo no conoce lenguajes.** `core`, `context`, `engineering`, `learning` y
   `economics` no nombran ningún lenguaje ni ecosistema: una prueba de arquitectura lo
   comprueba sobre el código (sin comentarios). Lo específico entra por dos sitios: *packs*
   (datos) y *adaptadores de ecosistema* (`adapters/languages`: npm, Maven, Gradle), que solo
   conoce `platform/harness-factory`.
2. **Un pack es declarativo.** `packs/` contiene únicamente YAML y Markdown (otra prueba lo
   exige): analizadores por expresiones, plantillas de perfil de calidad, skills, knowledge,
   herramientas y políticas. Un pack no ejecuta código propio; lo que proponga (por ejemplo,
   los comandos de un perfil) pasa por los mismos controles que si lo hubiera escrito una
   persona: una plantilla propone, una persona aprueba.
3. **API versionada y dos clases de puntos de extensión.** `extensionApi: 1.0.0` sobre la
   arquitectura `9.0.0`. Los puntos *abiertos* (analizador, detector de perfil, skills,
   knowledge, tools, políticas, defaults de configuración) se pueden extender, reemplazar o
   desactivar; los *protegidos* (autorización, ledger, gateway de inferencia, motor de
   verificación, journal) no tienen registro: no existe forma de sustituirlos.
4. **Resolver explícito, sin instalación implícita.** Un pack se usa si lo pide
   `harness.yaml` (o, si no hay lista, los incorporados). Versión incompatible, capacidad que
   nadie provee, dos packs que proveen lo mismo, dependencia no pedida o ciclo son
   *problemas*: el harness no arranca y `hdp pack resolve` (comando de diagnóstico) los
   muestra. Instalar un pack que no resuelve no cambia nada. No se retira un pack del que
   otro depende ni uno que un run en curso está usando.
5. **Activación por repositorio.** Un pack se aplica a un repositorio cuando su regla de
   activación (archivos presentes) se cumple. Skills, políticas y coste de contexto se
   calculan con los packs que aplican a los repositorios de la tarea, no con todos.
6. **Código de terceros solo como plugin aislado, y solo para analizar.** Un plugin habla un
   protocolo JSON de una sola petición (`hdp-extension/1`) y hoy solo puede proveer
   `repository.analyzer`. Runtime `node`: proceso con el modelo de permisos de Node, lectura
   limitada a su propio directorio (ruta real) y entorno vacío. Runtime `process` (un
   ejecutable cualquiera): solo dentro del sandbox de contenedor, o con confianza explícita
   y registrada (`--trusted`). Los permisos concedidos son siempre `[]`.
7. **Ciclo de vida con conformidad.** `discovered → (validate, audit, test) → enabled →
   disabled`. Habilitar exige pasar la suite de conformidad, que incluye no perder lo que el
   analizador reemplazado ya sabía hacer (casos dorados). Si el contenido cambia después de
   aprobarlo, el plugin deja de ejecutarse hasta una nueva revisión; uno que falla
   repetidamente se detiene y el analizador declarativo vuelve a responder.
8. **Capas con autoridad.** La configuración se compone en orden
   `foundation → pack → organization → system → user → session`. Cada control tiene tipo
   (límite, orden, conjunto permitido…) y solo una capa con autoridad suficiente puede
   relajarlo; cualquiera puede endurecerlo. Un intento de relajación no se aplica en silencio
   ni se ignora: el harness no arranca y el inspector (`hdp config explain|diff|validate`)
   muestra el intento rechazado, su capa y su origen.
9. **Overlays con precondición.** Un overlay modifica lo que propone un pack (operaciones
   `add/replace/remove/test` por puntero JSON) y declara la versión para la que se escribió.
   Si la base no es la esperada, es fatal. Un overlay no es una vía para saltarse las capas:
   su resultado sigue teniendo la autoridad de un pack.
10. **Lockfile y deriva.** `harness.lock` fija packs, skills, plugins, políticas, el hash de
    la configuración resuelta y los schemas de las conexiones. Si el harness ya no es lo que
    dice su lock, no se inicia ni se reanuda ningún run hasta revisar y reconstruir
    (`hdp harness build`), que a su vez se niega sobre un harness inválido.
11. **Distribución reproducible y sin secretos.** `hdp harness export` escribe la definición
    (configuración, lock y extensiones propias del workspace). Dos exportaciones del mismo
    harness son idénticas byte a byte. Un secreto en cualquier archivo detiene la exportación
    sin mostrarlo. No viajan documentos, conexiones ni aprobaciones: quien importa conecta y
    aprueba lo suyo, y los plugins llegan apagados.
12. **El coste de contexto del harness se mide sobre lo que realmente se envía.** Reglas más
    los cuerpos de las skills activas en el peor caso, por repositorio. El catálogo
    (descripciones) se informa aparte porque no acompaña a una tarea. Un pack que excede su
    propio límite de descubrimiento invalida el harness.

## Alternativas descartadas

- **Plugins en el mismo proceso** (cargar módulos de terceros con `import`): tendrían acceso
  al ledger, al journal y a las credenciales. Contradice el DoD («los módulos de extensión no
  deben acceder directamente a recursos protegidos»).
- **Packs con scripts de instalación**: equivalen a ejecutar código no revisado al instalar.
- **Aplicar solo la parte válida de una capa y avisar**: un harness que arranca «casi como se
  configuró» es peor que uno que no arranca y dice por qué.
- **Resolver dependencias automáticamente**: añadiría packs que nadie pidió ni revisó.

## Consecuencias y límites

- El modelo de permisos de Node no es una frontera de seguridad frente a código nativo
  malicioso; se usa porque limita lectura, escritura, procesos y red de código JavaScript
  normal y se puede probar. Un ejecutable arbitrario necesita contenedor o confianza (D-22).
- El pack de Java se ha verificado en análisis, inventario, políticas y propuesta de perfil.
  La ejecución de sus comandos solo se ha ejercitado con un doble de pruebas
  (`tests/support/fake-jvm-toolchain`), porque en esta máquina no hay JDK ni Maven (D-21).
- Quedan fuera de packs dos tablas estáticas (extensiones escaneadas por el grafo y
  manifiestos conocidos del inventario) y la resolución de documentación instalada (L-79,
  L-80).
- El perfil de organización se indica por variable de entorno: quien controla el entorno
  controla esa capa (D-24).

## Evidencia

`tests/e2e/extensions.test.ts` (23 casos), `platform/packs/packs.test.ts`,
`platform/plugins/plugins.test.ts`, `platform/configuration/layers.test.ts`,
`adapters/languages/languages.test.ts`, `engineering/verification/profile-template.test.ts`
y las tres reglas añadidas a `tests/architecture/boundaries.test.ts`.
