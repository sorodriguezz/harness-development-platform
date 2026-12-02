# Estado de implementación

Cada entregable de la sección 23.2 de la especificación, con su estado real:

- **Verificado**: implementado y cubierto por pruebas que ejercitan su Definition of Done.
- **Equivalente local**: el puerto existe y hay una implementación propia que funciona y está
  probada; el adaptador externo que nombra la especificación queda pendiente de decisión.
- **Parcial**: funciona en parte; se indica qué falta.
- **Pendiente**: no implementado.

## MVP 1 — Trusted Resource Kernel

| Entregable | Estado |
|---|---|
| Trusted Kernel y contratos SPI mínimos | Verificado |
| Task Classification T0–T6, taxonomía y riesgo | Verificado |
| Repository Scope R0–R5 con read/write/verify | Verificado |
| Abstracciones Workspace y Repository (0, 1 y N) | Verificado |
| Inference Gateway con proveedor simulado y primer adaptador | Verificado. Adaptadores reales: los CLI con suscripción, Claude (`claude-code`) y Codex (`codex`), en modo `monitored` (D-02, ADR-018) |
| Token Ledger, reservas atómicas, incertidumbre, cancelación, cuotas | Verificado |
| Baseline de consumo, harness tax y tests adversariales | Verificado |

## MVP 2 — Engineering Foundation

| Entregable | Estado |
|---|---|
| Constitución versionada y AGENTS.md breve | Verificado. `hdp agents-md` genera el del repositorio consumidor |
| Skills base (Clean Code, SOLID, testing, debugging) en formato Agent Skills | Verificado. Selección y coste; aún no se inyectan en inferencias (L-22) |
| Specification Engine: requisitos, invariantes, aceptación, feature list | Verificado. Validación estructural, no semántica (L-18) |
| Independent Oracle, fixtures y tests protegidos | Verificado |
| Quality Gates: typecheck, lint, test, arquitectura, mutación según riesgo | Verificado. Complejidad y duplicación solo como comandos del perfil (L-15) |
| Evidence Store, hash del candidato y resultados | Verificado |
| Risk-Based Verification, baseline y legacy ratchet | Verificado |
| Sandbox para ejecutar checks | Verificado: `process`, `os` (macOS) y `container`; por defecto `auto`, el más fuerte disponible (D-06, L-20, ADR-016) |

## MVP 3 — Repository & System Intelligence

| Entregable | Estado |
|---|---|
| Repository Registry con identidades y fuentes autorizadas | Verificado |
| Workspace as Code y `workspace.lock` | Verificado |
| Snapshot Manager: baseline/candidate, commits y árboles exactos, invalidación, restauración | Verificado. No reproduce contenido sin commit (se reporta) |
| Component Catalog y relación muchos a muchos | Verificado |
| System Graph incremental con fuentes y cobertura | Verificado para relaciones declaradas, `package.json` y referencias a rutas OpenAPI (L-24, L-25) |
| Contract Registry y contratos versionados | Verificado para contratos declarados (L-28) |
| Impact Analyzer con conjuntos read/write/verify y dependencias desconocidas | Verificado |
| Permisos por repositorio y materialización selectiva | Verificado con orígenes locales (D-08, L-29) |

## MVP 4 — Technology Intelligence

| Entregable | Estado |
|---|---|
| Technology Inventory de stack y dependencias resueltas | Verificado para npm y pnpm (L-31) |
| Version Resolver compatible con ecosistema y política | Verificado: estable, madurez, runtime, seguridad, migración mayor aparte (L-37) |
| Context7 Adapter y fallback a documentación/tipos exactos | Parcial: fallback a tipos del paquete instalado verificado; adaptador Context7 pendiente (D-09) |
| OSV Adapter y normalización de advisories | Verificado, incluida comprobación en vivo con paquetes públicos |
| Dependency Admission Controller, aislamiento y rechazo fail-closed | Verificado (L-32) |
| Freshness Cache con TTL, invalidación y modo offline | Verificado |
| Deprecation Detection y verificación de símbolos/API | Parcial: versiones deprecadas y símbolos en tipos instalados (L-36); sin detección de uso de APIs deprecadas |
| Install Guard | Verificado: check `TECH-DEPS` en `hdp verify`, wrappers en modo `process`, sin red en modo `container` (L-33) |

## MVP 5 — Context OS

| Entregable | Estado |
|---|---|
| Context Compiler y protección/validación de fragmentos | Verificado: lo protegido nunca se descarta; si no cabe, se bloquea |
| Repository Maps bajo presupuesto | Verificado |
| Cross-repo Symbol Index mediante primer adaptador estático | Verificado: extractor léxico TS/JS, Python y Java (L-38) |
| Federated Retrieval autorizado y ranking selectivo | Verificado: alcance de la tarea más dependencias del grafo; nunca abre repos no autorizados (L-39) |
| Working Set Manager y Delta Context | Verificado |
| Observation Masking y deduplicación/invalidación | Verificado |
| Artifact Offloading con rehidratación y límites de salida | Verificado, con ACL heredada del repositorio de origen |
| Prompt Caching provider-aware y Context Profiler | Parcial: prefijo estable y perfilador verificados; sin gestión de caché por proveedor (L-42) |

## MVP 6 — Adaptive Runtime

| Entregable | Estado |
|---|---|
| Agent Adapters con capability handshake y modos strict/monitored explícitos | Verificado: `native-governed` (strict), `claude-code-agent` y `codex-agent` (monitored con consentimiento; rechazados bajo strict). El agente se detiene donde termina el presupuesto, y el presupuesto permite lo que cada llamada del CLI relee. Ejecuciones reales de la misma corrección: Claude 2.1.334 terminó y verificó con 22.297 tokens; Codex 0.172.0, con 175.868 (D-11, L-46, L-142, ADR-018) |
| Adaptive Planning con plan versionado y scope validado | Verificado: solo desde el tier configurado o para features; el plan se valida contra el alcance y los criterios y se rechaza con motivos (L-48) |
| Reflection basada en evidencia y reparación dirigida | Verificado: el siguiente intento recibe los hallazgos del motor de verificación, no una autoevaluación del agente |
| Durable Execution: state machine, checkpoints, handoff, cancel/recovery | Verificado, incluido `kill -9` a mitad de inferencia y reanudación en otro proceso (L-49) |
| Model Router y adaptive reasoning según evaluaciones | Parcial: ruta por tier y una escalada preautorizada en configuración; no hay datos de evaluación que la ajusten (M-15) |
| Shared Budgets y delegación acotada, sin agentes permanentes por rol | Verificado: cada paso de un plan corre dentro de una parte del presupuesto único de la tarea; no hay subagentes (L-50) |
| Termination Controller: no-progress, repeated failure, oscillation, budget | Verificado, más límite de reparaciones y verificador no disponible |

## MVP 7 — Tool Intelligence

| Entregable | Estado |
|---|---|
| CLI Adapter con argumentos/schema/timeout/aislamiento | Verificado: sin shell, binario fijado por digest al aprobar, entorno mínimo, un valor nunca se convierte en opción (L-55) |
| OpenAPI Adapter, allowlist y secret refs | Verificado contra un servidor HTTP local: solo operaciones permitidas, solo el host aprobado, sin redirecciones, credencial por referencia `env://` y redactada (L-57) |
| Knowledge Providers para archivos y documentación, ACL/provenance | Verificado: procedencia por fragmento, reindexado al cambiar, permiso por fuente, retención frente a modelos externos (L-60) |
| MCP Manager y lifecycle de schemas/conexiones | Verificado: cliente stdio propio, negociación de versión, paginación, `list_changed` (L-56) |
| Tool Discovery y Schema Compiler/Cache | Verificado con 1.000 tools: superficie de 6 herramientas, búsqueda sin leer schemas, compilación bajo demanda (L-58, L-59) |
| Code Mode sandbox y gateway por llamada; pruebas de escape y cuotas | Verificado: proceso aislado con el modelo de permisos de Node, 10 intentos de escape, cuotas de tiempo, memoria, llamadas, concurrencia y tamaño (L-54) |
| Tool Output Gateway, raw artifacts y filtrado estructurado | Verificado: vista compacta con lo omitido, artefacto íntegro paginable, selección de campos, ACL heredada de la herramienta |
| Snippet Registry y Execution Journal de operaciones externas | Verificado: snippets versionados, evaluados con fixtures, aprobados por un usuario e invalidados al cambiar un schema; journal con reconciliación (L-62, L-63) |

Además: HDP como servidor MCP (`hdp mcp serve`), probado con el cliente propio (L-61).

## MVP 8 — Cross-Repository Coordination

| Entregable | Estado |
|---|---|
| Dependency DAG y validación de dependencias/ciclos | Verificado: se deriva del grafo del sistema sin modelo (contrato primero, proveedor antes que consumidor); los ciclos se agrupan en un cambio coordinado, nunca se ordenan a dedo; lo desconocido se reporta (L-72) |
| Blackboard versionado y con permisos | Verificado: claves con schema, dueño, versión, compare-and-set y tamaño acotado; un agente no puede escribir una decisión (L-75) |
| Deterministic Task Scheduler con concurrencia limitada | Verificado (13 pruebas, una de propiedades): bloquea dependientes de un fallo, deja seguir lo independiente, excluye escritores del mismo recurso. Los pasos de un run siguen siendo secuenciales (L-64) |
| System Change Sets, PRs y estados por operación | Equivalente local: change set con revisión CAS, operaciones `pending…compensated` y estados `prepared…failed`; las ramas se crean en el repositorio local registrado y los PR son registros locales (D-16, L-71) |
| Contract Compatibility y Compatibility Matrix | Verificado para OpenAPI con un comparador propio: breaking / non-breaking / unknown y matriz consumidor × versión ligada a contenido exacto; `unknown` nunca es `passed` (D-19, L-66, L-67, L-68) |
| Multi-repo Integration mediante entorno efímero y System Verification | Equivalente local: composición efímera de árboles (candidatos exactos + baselines) con checks aprobados por una persona, ejecutados en el sandbox; no levanta servicios y la evidencia lo dice (D-18, L-69) |
| Partial Operation Recovery, journal, reconciliación y optimistic concurrency | Verificado: intención registrada antes del efecto, base esperada comprobada antes de cada operación, `uncertain` cuando no se sabe, reconciliación por consulta, y `kill -9` a mitad de publicación |
| Coordinated Delivery, Expand-Migrate-Contract y aprobaciones | Verificado: publicación en orden de dependencias tras aprobación ligada a la composición; fases expand/migrate/contract con sus reglas; nunca fusiona ni despliega (D-17, L-70, L-73, L-74) |

Definition of Done, como pruebas (`tests/e2e/coordination.test.ts`, 27 casos): feature entre
proveedor y consumidor verificada en composición exacta; un cambio de rama invalida la
evidencia; un fallo parcial de publicación no duplica un PR; un fallo de integración impide
el éxito global; presupuesto único y alcances respetados; un repositorio sin cambios
cross-repo usa el camino rápido; no hay transacción Git distribuida fingida.

## MVP 9 — Extensible Platform

| Entregable | Estado |
|---|---|
| Plugin SDK/SPI público versionado con suite de conformidad | Verificado para el único punto que la API 1 abre a código de terceros (`repository.analyzer`): protocolo `hdp-extension/1`, manifiesto validado y suite de conformidad con casos dorados del analizador reemplazado (L-84) |
| Extension Host aislado y lifecycle | Verificado para plugins Node (lectura solo de su directorio, sin escritura, procesos, red ni entorno: comprobado con una sonda). Un ejecutable arbitrario solo corre en contenedor o con confianza explícita y registrada; con Docker apagado solo se ha ejercitado la segunda vía (D-22, L-85) |
| Engineering Packs, registry y dependency resolver básico | Verificado: packs declarativos, registro con extend/replace/disable y conflictos explícitos, resolver sin instalación implícita, activación por repositorio. No hay registry remoto ni firmas (D-23, L-81) |
| Java Pack con build/testing/arquitectura y knowledge específico | Parcial: analizador, inventario Maven/Gradle, plantillas de perfil, skills, knowledge y herramienta verificados; la ejecución de sus comandos solo con un doble de pruebas, porque no hay JDK ni Maven instalados (D-21, L-77, L-78) |
| TypeScript Pack equivalente con otras herramientas | Verificado sobre el fixture `scheduling` con el toolchain real de Node |
| Profiles y overlays con composición de autoridad e inspector | Verificado: capas con controles tipados, relajación rechazada (y visible en `config explain/diff/validate`), overlays con precondición y versión. El perfil de organización y el de usuario se indican por variable de entorno (D-24, L-86) |
| Harness Lockfile e invalidación por cambios de schema/versiones | Verificado: packs, skills, plugins, políticas, configuración resuelta y schemas de conexiones; la deriva impide iniciar o reanudar runs (L-88) |
| Harness Factory resource-aware, import/export y custom providers | Verificado: `harness create/validate/profile-context/build/status/export/import`; exportación reproducible byte a byte y sin secretos; el import no trae aprobaciones (L-89, L-90) |

Definition of Done, como pruebas (`tests/e2e/extensions.test.ts`, 23 casos): un proyecto Java
y uno TypeScript funcionan con los mismos contratos y el núcleo no nombra ningún lenguaje
(`tests/architecture/boundaries.test.ts`); un usuario añade documentos, una CLI, una política
y una skill; un analizador se reemplaza por SPI con un plugin aislado; un pack incompatible y
un override inseguro se rechazan; export/import reproducible y sin secretos; la huella de
contexto se mide; los módulos de extensión no alcanzan recursos protegidos. **Salvedad:** la
verificación del proyecto Java usa un doble de `mvn` que no compila ni ejecuta nada (D-21).

Corrección hecha durante este MVP: `GitRepositoryProvider.exportCommit` tenía una carrera
(si `tar` cerraba antes que `git archive`, la exportación se daba por fallida). Aparecía como
fallo intermitente de `tests/e2e/coordination.test.ts` bajo carga. Corregida, con una prueba
de regresión (`adapters/git/git.test.ts`) que falla siempre con el código anterior.

## MVP 10 — Continuous Technology Lifecycle

| Entregable | Estado |
|---|---|
| System SBOM Inventory y escaneo transitivo por artefacto/ambiente | Parcial: SBOM CycloneDX 1.6 por repositorio y por sistema, reproducible, que declara su cobertura (`hdp:completeness`, `hdp:not-covered`, `hdp:evidence-level: source`). El escaneo del sistema pregunta una vez por versión distinta e incluye las transitivas del lockfile. **No hay** inventario por artefacto construido ni por ambiente desplegado, ni validación contra el schema oficial (L-92, L-93) |
| Shared Dependency Graph y consumidores afectados | Verificado: qué repositorios resuelven qué paquetes, divergencia de versiones, consumidores internos y exposición a un advisory (afectado / no afectado / desconocido), con los repositorios no legibles nombrados |
| Lifecycle Tracker, salud, EOL y deprecaciones | Verificado con datos locales (`.harness/lifecycle.yaml`): soportado, solo seguridad, fin de vida y desconocido como respuestas distintas; deprecado y retirado desde el registry. El adaptador de endoflife.date está implementado y probado con respuestas simuladas, nunca contra el servicio (D-27, L-96) |
| Supply Chain Security, procedencia, integridad y excepciones | Parcial: origen, integridad presente, scripts de instalación y paquetes privados resueltos desde un registry público, leídos del lockfile; excepciones con dueño, motivo y vencimiento, revocables. **No se verifican** firmas, procedencia de build ni que el artefacto coincida con su hash; el informe lo dice (L-94, D-28) |
| Renovate Adapter o equivalente para propuestas de update | Equivalente local: planificador propio (`hdp upgrade discover`) que propone la versión que la política de selección acepta con evidencia vigente, o dice qué falta. Sin adaptador de Renovate (D-26) |
| OpenRewrite Adapter/codemods con verificación | Equivalente local: recetas declarativas de reemplazo de texto (`.harness/recipes`), deterministas y verificadas como cualquier candidato. No analizan sintaxis; sin adaptador de OpenRewrite, que necesita una JVM (D-26, L-97) |
| Batch Changes, cohortes y repositorios canarios | Verificado: canario primero, olas del tamaño configurado, una tarea T0 por repositorio en copia aislada, verificación por el motor y entrega al árbol de trabajo sin commit. Sin publicación en un host de código (D-16, L-101) |

Definition of Done, como pruebas (`tests/e2e/lifecycle.test.ts`, 34 casos): un advisory
compartido identifica los repositorios afectados cruzándolo con el grafo, con 0 consultas a
fuentes y 0 llamadas a modelo; se propone una actualización segura comprobando grafo y
compatibilidad de cada repositorio; un canario fallido bloquea la expansión y no se puede
omitir; una versión vulnerable o sin soporte se rechaza según política; las excepciones
vencen solas y se pueden revocar; una tarea local no consulta ninguna fuente ni toca otros
repositorios, y un lote mueve un solo paquete; la entrega deja cambios sin confirmar y no
crea commits, ramas, merges ni despliegues.

Corrección hecha al escribir las pruebas: revocar dos veces una excepción registraba dos
eventos de revocación; ahora la segunda es un conflicto.

## MVP 11 — Self-Evolving Skills

| Entregable | Estado |
|---|---|
| Version-aware Skill Registry y Skill Router/Composition | Verificado: versiones de cada skill con su texto exacto y estado (`candidate`, `validated`, `active`, `stale`, `quarantined`, `deprecated`, `archived`); composición con `extends`; selección por tarea según categoría, tier, repositorios y versiones de tecnología de los repositorios que la tarea cambia; una skill fuera de uso no se carga y se dice por qué |
| System Memory con namespaces, procedencia y lifecycle | Verificado: registros con namespace, fuentes, clasificación, vencimiento, estados y dependencias; credenciales eliminadas y registro en cuarentena; verificación solo con una fuente; promoción a un alcance mayor por una persona y limitada por la clasificación; lectura por namespace con el permiso del repositorio. La memoria verificada y pertinente entra al contexto de la tarea con presupuesto propio y marcada como recuerdo, no como regla (`context.memory`). La búsqueda es léxica |
| Knowledge Dependency Graph e invalidación selectiva | Verificado para skills y memoria: hechos de tecnología (versiones en uso en repositorios legibles) y de fuentes de knowledge (digest); solo se toca lo que depende de un hecho que cambió, sin modelo. Snippets, plantillas, packs y recetas no están en el grafo (L-118) |
| SkillOpt Adapter con SkillOpt-Sleep y Dataset Builder | Equivalente local: puerto `SkillOptimizer` con un optimizador reflexivo propio que pasa por el `InferenceGateway`; Dataset Builder verificado (reparto determinista por escenario, holdout primero, fijado en el candidato). SkillOpt no está integrado (D-32, L-106) |
| Cross-repo Experience Replay, sandbox y snapshots exactos | Parcial: cada escenario se repite desde los commits exactos del run original, en copia aislada y sin aplicar nada, con el oráculo protegido leído de ese commit. Verificado con escenarios de un repositorio; las experiencias de varios repositorios (namespace de sistema) están implementadas y no ejercitadas de extremo a extremo (L-115) |
| Multi-objective Evaluation, holdout, variantes por modelo/tecnología | Parcial: correctitud (veredicto del motor), regresión por política obligatoria y tokens, sobre holdout, con intervalo de Wilson; candidato incompatible con las versiones en uso se rechaza. Sin variantes por modelo ni por tecnología: una evaluación vale para el proveedor y modelo con que se hizo (L-109) |
| Promotion y rollback con aprobación y budget separado | Verificado: promover y revertir son acciones de una persona (`skill.promote`, prohibida a agentes), exigen una evaluación elegible que siga siendo cierta, restauran archivos exactos, reconstruyen `harness.lock` y se pagan de un presupuesto propio del pipeline |

Definition of Done, como pruebas (`tests/e2e/learning.test.ts`, 18 casos, y 62 unitarias en
`learning/`): un candidato se genera solo con experiencias de repositorios con permiso y
alcance suficiente (el optimizador no ve el holdout, ni repositorios sin permiso, ni el
registro en cuarentena); la evaluación repite solo los escenarios apartados, desde los
commits exactos, sin tocar un árbol de trabajo y con presupuesto propio; un candidato con
una regresión en una política obligatoria se rechaza aunque ahorre tokens, y uno escrito
para versiones que ya nadie usa también; una versión nueva de una tecnología deja `stale`
solo la skill cuyo rango quedó fuera e invalida solo la memoria que dependía de ella;
rollback restaura los archivos exactos y registra el motivo; la memoria de un repositorio no
se devuelve a una tarea de otro ni a quien no puede leerlo; el optimizador no puede escribir
archivos, manifiestos ni bloques protegidos, y un texto que ordena reescribir los casos de
aceptación no gana nada. El beneficio se demuestra con la evaluación: 2/2 escenarios de
holdout verificados contra 0/2, y en otro caso los mismos 2/2 con 21 % menos tokens. Todo
con el proveedor determinista guionizado; ninguna llamada real a un modelo.

Correcciones hechas al escribir las pruebas: un texto retirado por rollback podía volver a
proponerse con otro número de versión; ahora se rechaza. Una repetición que fallaba porque
el perfil de calidad aprobado ya no era el del commit contaba como fallo y ponía en
cuarentena a un candidato correcto; ahora la evaluación queda inconclusa. Una versión
archivada por una edición manual seguía sin poder cargarse si se restauraban sus archivos.
Guardar memoria en el namespace de un repositorio no exigía poder leerlo.

## MVP 12 — Meta-Harness

| Entregable | Estado |
|---|---|
| Experiment Engine y diagnóstico causal, ablations y canary | Parcial: motor de experimentos verificado (candidato = cambio a `harness.yaml`, reparto desarrollo/holdout fijado al registrar, brazos aislados, canario, presupuesto propio, reglas de decisión) y 6 ablations con nombre. El «diagnóstico causal» es una atribución por reglas sobre cómo terminó cada run (`hdp diagnose`); la única evidencia causal son las ablations (L-131) |
| Harness Tax Metrics y Token/Context Profiler completo | Parcial: `hdp profile tokens` por fase, repositorio, modelo, propósito, tipo de contenido y skill, con harness tax en dos ejes que no se suman. El contenido por tipo es una estimación hecha al ensamblar y no hay desglose por herramienta (L-132) |
| Engineering Efficiency Benchmark y evaluaciones de tecnologías | Parcial: suite semilla de 6 tareas (una por grupo) con checks que fallan antes y pasan con la solución de referencia, comparación de variantes del harness, y 10 casos de decisiones de tecnología sobre fixtures fechados. No es el benchmark de 300 tareas de la especificación y nunca se ha ejecutado con un modelo real (D-37, D-38, L-133, L-135) |
| Multi-Repository Benchmark y pruebas 1→N | Parcial: la misma tarea local con 1, 10 y 100 repositorios registrados cuesta los mismos tokens y llamadas, y el impacto de un cambio de contrato encuentra a todos los consumidores (recall y precisión 1). No hay benchmark de tareas que cambien varios repositorios (L-134) |
| Production Feedback y reproducción segura de incidentes | Equivalente local: informe `IncidentReport` importado desde un archivo, sin credenciales; reproducción del check en copia desechable dentro del sandbox, decidida por el código de salida; tarea de corrección que protege el check; fix verificado con el mismo check. Sin adaptadores de plataformas de incidentes, OpenTelemetry ni Prometheus (D-36, L-128, L-138) |
| Self-Maintenance de runtime, adapters, modelos, packs y fuentes | Parcial: informe de lo obsoleto, redundante o poco confiable (copias de repeticiones, memoria vencida, skills no cargables/redundantes/sin uso, verificadores inestables, deriva del lockfile, problemas de extensiones, reservas inciertas, adaptadores no disponibles), limpieza acotada al directorio de estado, y copia verificada del estado con `hdp maintenance restore`. No detecta versiones nuevas de modelos, adaptadores ni del runtime (L-139) |
| Security Audit, adversarial evaluation y certificación completa | Verificado: `hdp audit system` con 15 controles sobre los invariantes del kernel, comprobados desde el estado, y pruebas adversariales de manipulación. El journal es una cadena de hashes que se compara con copias y anclas. En macOS una instalación por defecto certifica tras `hdp harness build` y `hdp maintenance backup`. Certificar dice que el estado es coherente con los invariantes, no que el código producido sea correcto (D-40, ADR-019) |
| Longitudinal Evaluation, promoción controlada, rollback y simplificación | Verificado: promover es de una persona y exige un resultado elegible y vigente sobre el holdout; conserva comentarios del archivo y reconstruye `harness.lock`; rollback restaura el texto exacto (o la ausencia de archivo); lo promovido se vuelve a medir y, si ya no se sostiene, se recomienda el rollback; una ablation elegible se lista como simplificación |

Definition of Done, como pruebas (`tests/e2e/meta-harness.test.ts`, 31 casos;
`tests/e2e/benchmarks.test.ts`, 8; `tests/adversarial/meta-harness.test.ts`, 7; y 41
unitarias en `meta-harness/`): un candidato se compara con la configuración en uso solo en
los escenarios apartados al registrar el experimento, y un resultado sobre los de desarrollo
no permite promover; el resultado trae intervalo de la tasa de éxito de cada brazo,
diferencia pareada de tokens con su intervalo, tokens y llamadas; una regresión de calidad
(detenida en el canario), de seguridad (estructural, sin repetir nada, y de comportamiento)
o de contabilidad rechaza al candidato aunque ahorre, y un presupuesto agotado deja el
resultado inconcluso; una tarea local cuesta lo mismo con 1, 10 y 100 repositorios
registrados; el rollback restaura el archivo exacto, solo una vez y no sobre un archivo
editado a mano. Nada se instala sin evaluación y sin una persona: no existe un camino que
cambie `harness.yaml` por sí solo, un experimento no puede cambiar los ajustes que lo
juzgan, un brazo no puede promover y un resultado deja de valer si cambian la
configuración, las políticas, los perfiles aprobados o el modelo. Todo con el proveedor
determinista guionizado; ninguna llamada real a un modelo.

**Auditoría del sistema completo:** [`docs/audit-v9.0.md`](audit-v9.0.md). Conclusión: la
v9.0 **no se declara implementada por completo**; se declara qué está verificado, qué es un
equivalente local, qué es parcial y qué necesita una acción del responsable.

Correcciones hechas al escribir las pruebas de este MVP: `tsconfig.json` no incluía
`engineering`, `execution`, `learning`, `technology`, `context` ni `meta-harness`: su código
se comprobaba por estar importado, pero sus archivos de prueba no pasaban por `tsc`. Al
incluirlos apareció un solo error de tipos, en un helper de una prueba de Code Mode.
Reescribir `harness.yaml` al
promover perdía comentarios en línea, cambiaba el espaciado de listas y añadía una línea en
blanco antes de un comentario final. Medir sobre los escenarios de desarrollo marcaba el
experimento como evaluado. Un harness abierto antes de una promoción seguía midiendo y
revirtiendo con la configuración anterior; ahora se niega hasta reabrirse. La tarea de un
incidente se creaba antes de que su check estuviera en un commit, y el run lo veía como un
archivo protegido borrado; ahora la tarea se crea con el check ya confirmado. Un control de
auditoría fallido podía no decir qué hacer. La prueba de arquitectura tomaba por imports
las cadenas de los fixtures del benchmark.

## Después de los 12 MVP — decisiones delegadas (2026-12-02)

El responsable delegó las 43 decisiones pendientes y las mejoras propuestas. Qué se decidió
y por qué está en [`docs/backlog.md`](backlog.md); lo estructural, en los ADR 018 a 020 y en
las ampliaciones de 015 y 016. El uso desde Claude Code y Codex, en el ADR 021.

| Incremento | Qué cambió | Commit |
|---|---|---|
| Journal y harness vigente | Journal encadenado por hash y comparado con copias y anclas; `hdp maintenance restore`; una sola tabla de patrones de credenciales; `verify`, herramientas, tareas y runs se niegan con un harness desviado de su lockfile o de la configuración del disco | `b1f3f2d` |
| Aislamiento | Sandbox del sistema operativo en macOS para checks, Code Mode y plugins; `execution.sandbox.mode: auto`; una instalación por defecto puede certificarse | `0958994` |
| Medir con ruido | Repeticiones por escenario en experimentos y evaluaciones de skills; con un proveedor no determinista, menos de 3 repeticiones dejan inconclusa una comparación favorable; presupuesto por brazo | `af0f1e5` |
| Agente acotado y contexto con memoria | El agente del CLI se lee turno a turno y se detiene donde termina el presupuesto; el optimizador no envía experiencias fuera sin permiso; memoria verificada en el contexto de la tarea; el check de un incidente se propone al perfil de calidad. (Incluía un proveedor por API, retirado después) | `0f0a0bd` |
| Personas | `hdp grant list/revoke`, `hdp repo revoke`, `hdp budget unblock`; separación de funciones opcional; registries aprobados que solo se estrechan; `hdp lifecycle report --within`; evidencia de un lote que caduca si cambia el perfil o la receta; una salida larga nombra lo que falló | `3ce6c1f` |
| CLI con suscripción | Adaptador del Codex CLI (`codex`, `codex-agent`); `agents.runs` nombra al que ejecuta las tareas; el presupuesto de una tarea permite lo que cada llamada del CLI relee; se retira el proveedor por API | `ca203f7` |
| Dentro del agente que ya se usa | Superficie de sesión por MCP con seis herramientas (`hdp mcp serve --session`): abrir tarea, contexto, verificar, delegar, dependencias y documentación; `hdp integrate claude-code\|codex [--remove] [--ask]` escribe y quita los archivos del proyecto; el harness se abre en cada llamada (ADR-021, D-45, D-46) | este commit |
| Terminar el uso previsto | `hdp init --agent` (acceso, `harness.yaml`, perfil propuesto, integración); hook `hdp hook guard` para Claude Code y Codex; `hdp run "texto"` y `hdp chat` (modo gestionado) con perfiles `economical\|balanced\|thorough\|critical`; recordatorio de verificar (`hdp hook stop`); integración y proveedor OpenCode (`opencode`, `opencode-agent`) con reglas de permiso que rechazan tus comandos; integración y proveedor Gemini por Antigravity (`agy`, `agy-agent`) con hooks | `defef25`, `ac6233b` y este commit |

Suite al cerrar: **946 pruebas, 943 pasan, 0 fallan, 3 omitidas** (las del sandbox de
contenedor: Docker no responde en esta máquina). `pnpm check` sin errores.

Ejecuciones reales (gastan suscripción), todas la corrección T2 de `fixtures/scheduling`:

| CLI | Autorizado | Resultado | Tokens brutos |
|---|---|---|---|
| Claude | 15.000 | detenido por presupuesto tras 2 turnos | 12.901 |
| Claude | 40.000 | terminado y verificado, 4 turnos | 22.052 |
| Claude, presupuesto por defecto | 45.800 | terminado y verificado, 4 turnos | 22.297 |
| Codex, presupuesto por defecto | 161.400 | terminado y verificado; pasó el límite | 175.868 |

Tras la de Codex el presupuesto por defecto suma también el contexto que el agente relee
(T2 con Codex: 209.400); esa cifra no se volvió a ejecutar.

Integración, la misma corrección en un proyecto con `hdp integrate` recién ejecutado:

| CLI anfitrión | Modo | Resultado | Lo que HDP midió |
|---|---|---|---|
| Claude Code 2.1.334 | integrado: `task_open`, edita, `task_verify` | PASSED, 12 s | nada: lo gasta el anfitrión (L-146) |
| Claude Code 2.1.334 | delegado: `task_open`, `task_delegate` | run verificado y aplicado con `hdp apply`, 18 s | 28.157 tokens de 93.800 |
| Codex 0.172.0 | integrado: `task_open`, `task_context`, edita, `task_verify` | PASSED | nada: lo gasta el anfitrión |

Lo que no se hizo y por qué: nada que requiera instalar software, publicar o gastar la
suscripción a escala. La lista está en «Lo que solo puede hacer el responsable» de
`docs/backlog.md`.
