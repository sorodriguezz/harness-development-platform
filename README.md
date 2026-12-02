# Harness Development Platform (HDP)

Plataforma para construir y ejecutar harnesses de ingeniería de software sobre uno o varios
repositorios, gobernando contexto, tokens, permisos, contratos y evidencia.

La arquitectura objetivo está en [`docs/design/HDP_v9.0_Master_Specification.md`](docs/design/HDP_v9.0_Master_Specification.md).
Este repositorio la implementa por incrementos verticales.

## Estado

El estado de cada entregable está en [`docs/status.md`](docs/status.md) y los límites,
mejoras y decisiones tomadas en [`docs/backlog.md`](docs/backlog.md).

**MVP 1 — Trusted Resource Kernel**: una operación gobernada, con identidad, límites, estado
y presupuesto, sin acoplamiento a un repositorio.

| Capacidad                                                                   | Dónde                                        |
| --------------------------------------------------------------------------- | -------------------------------------------- |
| Autorización default-deny, grants y journal de auditoría append-only        | `core/kernel`, `core/policies`, `core/state` |
| Clasificación T0–T6, alcance R0–R5 y riesgo, independientes y sin modelo    | `economics/classification`                   |
| Workspace de 0, 1 o N repositorios con un mismo contrato; snapshots exactos | `systems/*`, `adapters/git`                  |
| Token ledger con reservas atómicas, incertidumbre, cuotas y recuperación    | `economics/budget`                           |
| Inference Gateway con admisión por _capability handshake_                   | `economics/inference-gateway`                |
| Proveedores: `native-governed` (determinista) y `claude-code` (Claude CLI)  | `adapters/`                                  |
| Baseline de consumo y prueba de harness tax 1→100 repositorios              | `benchmarks/baseline`, `tests/e2e`           |

**MVP 2 — Engineering Foundation**: correctitud verificable de un cambio localizado.

| Capacidad | Dónde |
|---|---|
| Especificación de tarea aprobada y versionada, con tests de aceptación protegidos | `engineering/specifications` |
| `hdp verify`: checks aprobados sobre una copia exacta del candidato, sin modelo | `engineering/verification` |
| Evidencia ligada al contenido evaluado; feature list derivada de la evidencia | `engineering/verification`, `platform/harness-factory/assurance.ts` |
| Mutación de operadores de frontera y ratchet de deuda heredada | `engineering/verification` |
| Sandbox de proceso y de contenedor para ejecutar checks | `execution/sandbox` |
| Constitución versionada y skills base en formato Agent Skills | `engineering/knowledge`, `packs/`, `learning/skills` |

```bash
hdp quality init my-repo --write      # propone .harness/quality.yaml a partir de los scripts
hdp quality approve my-repo           # un usuario aprueba el perfil
hdp task create --spec spec.yaml      # requisitos, criterios, alcance y tests protegidos
hdp verify TASK-0001                  # 0 verificado · 9 falló un check · 10 no se pudo verificar
hdp evidence TASK-0001                # evidencia y si sigue vigente
hdp features                          # estado derivado de la evidencia
```

`fixtures/scheduling/` es un proyecto de ejemplo completo (perfil, especificación y tests).

**MVP 3 — Repository & System Intelligence**: el sistema, no el repositorio, como unidad.

| Capacidad | Dónde |
|---|---|
| Grafo de sistema con evidencia, estado y cobertura por relación; descubrimiento incremental sin modelo | `systems/system-graph` |
| Registro de contratos versionados y consumidores conocidos | `systems/contract-registry` |
| Analizador de impacto: qué leer, modificar y verificar, y qué no se puede saber | `systems/impact-analysis` |
| `workspace.lock`, restauración exacta de snapshots, materialización bajo demanda | `systems/workspace`, `systems/snapshots` |

```bash
hdp repo grant core --access index     # indexar es un permiso distinto de leer
hdp system discover                    # refresca el grafo; reporta lo que no pudo cubrir
hdp contracts consumers reservation-api
hdp system impact TASK-0001            # alcance real frente al declarado; nunca lo amplía solo
hdp workspace lock
```

**MVP 4 — Technology Intelligence**: conocimiento tecnológico con fuente y fecha, sin modelo.

| Capacidad | Dónde |
|---|---|
| Inventario de lo que cada repositorio resuelve de verdad (lockfiles) | `technology/inventory` |
| Admisión de dependencias: identidad, compatibilidad y vulnerabilidades; falla cerrado | `technology/dependency-admission` |
| Selección de versión: estable, madura, compatible y sin vulnerabilidades conocidas | `technology/versions` |
| Evidencia con vigencia; fuentes npm y OSV; modo offline por defecto | `technology/freshness`, `adapters/registries`, `adapters/security` |
| `hdp verify` rechaza dependencias no admitidas; guardia de instalación | `engineering/verification`, `execution/sandbox` |

```bash
hdp tech inventory
hdp tech recommend express --repo api
hdp deps evaluate npm:express@5.1.0 --repo api   # 0 admitida · 9 rechazada · 10 bloqueada por falta de evidencia
hdp security scan                                 # nunca dice «seguro»
hdp docs resolve zod --repo api --symbol parse
```

Por defecto no se contacta ninguna fuente externa. Para consultar el registro npm y OSV:
`technology: { mode: online }` en `harness.yaml`.

**MVP 5 — Context OS**: el contexto como recurso, no como conversación ilimitada.

| Capacidad | Dónde |
|---|---|
| Compilador de contexto: reglas y contrato protegidos, deduplicación, ajuste al presupuesto | `context/compiler.ts` |
| Índice de símbolos, mapa de repositorio y recuperación selectiva por alcance | `context/` |
| Working set con offloading, masking y compactación determinista | `context/working-set.ts` |
| Artefactos recuperables bajo los permisos del repositorio de origen | `platform/harness-factory/context.ts` |

```bash
hdp context inspect TASK-0001          # qué recibiría la próxima inferencia, ítem a ítem
hdp context profile TASK-0001          # a dónde van los tokens y comparación con «todo»
hdp infer --task TASK-0001 --context --prompt "..."
hdp repo map core --max-tokens 800
```

**MVP 6 — Adaptive Runtime**: un agente resuelve una tarea y se detiene con evidencia.

| Capacidad | Dónde |
|---|---|
| Run durable: máquina de estados, reanudación en otro proceso, cancelación y handoff | `execution/runtime` |
| Estrategia según la tarea: determinista, directa o con plan validado contra el alcance | `execution/runtime/strategy.ts` |
| Reparación a partir de los hallazgos de la verificación; parada por falta de progreso | `execution/runtime/termination.ts` |
| Candidato en una copia aislada; cada edición se comprueba contra el alcance | `execution/runtime/edits.ts`, `platform/harness-factory/runs.ts` |
| Aprobación ligada al contenido verificado y entrega como parche | `platform/harness-factory/runs.ts` |

```bash
hdp run TASK-0001                      # 0 verificado · 10 bloqueado · 7 cancelado
hdp run show RUN-0001                  # handoff: qué está verificado, qué falta y qué hacer
hdp resume RUN-0001                    # tras una interrupción o tras ampliar el presupuesto
hdp approve RUN-0001                   # solo si el riesgo lo exige; se niega si el candidato cambió
hdp run patch RUN-0001                 # el cambio, como parche
hdp apply RUN-0001                     # lo aplica al árbol de trabajo (sin commit) y lo verifica ahí
```

El run nunca toca el árbol de trabajo: construye el candidato en una copia y solo `hdp apply`
lo trae. Con `--provider claude-code-agent` el que edita es el Claude CLI (modo `monitored`,
con consentimiento en `harness.yaml`); véase L-45 en el backlog sobre su consumo.

**MVP 7 — Tool Intelligence**: herramientas propias, MCP y Code Mode sin saturar el contexto.

| Capacidad | Dónde |
|---|---|
| Registro y descubrimiento: miles de tools, seis en el contexto del agente | `execution/tools/registry.ts` |
| Gateway: autorización, validación JSON Schema, cuota y journal en cada llamada | `execution/tools/gateway.ts` |
| Adaptadores: CLI sin shell, OpenAPI con allowlist, cliente MCP stdio, documentos | `adapters/cli`, `adapters/openapi`, `adapters/mcp`, `adapters/documentation` |
| Code Mode: composición de llamadas en un proceso aislado | `execution/code-mode` |
| Salidas compactas con el resultado íntegro como artefacto | `execution/tools/output.ts` |
| Journal de operaciones externas y reconciliación; snippets reutilizables | `execution/tools/journal.ts`, `snippets.ts` |
| HDP como servidor MCP | `apps/mcp-server` |

```bash
hdp connect .harness/connections/scheduling-api.yaml   # CLI, OpenAPI, MCP o una carpeta de documentos
hdp tools search "validar regla de agenda"             # sin cargar schemas
hdp tools call scheduling-api.getSchedulingRule --input '{"ruleId":"r2"}'
hdp tools grant TASK-0001 --tools 'scheduling-api.*'   # un agente no tiene nada hasta que se le concede
hdp code run inspect.js --tools platform.services_list,platform.services_inspect
hdp journal                                            # operaciones externas: hechas, fallidas, dudosas
hdp knowledge search "regla de solapamiento"
hdp mcp serve --task TASK-0001                         # HDP como servidor MCP para un agente externo
```

**MVP 8 — Cross-Repository Coordination**: cambios completos y recuperables entre repositorios.

| Capacidad | Dónde |
|---|---|
| DAG de dependencias derivado del grafo del sistema, sin modelo | `systems/coordination/dag.ts` |
| Scheduler determinista con concurrencia limitada | `execution/scheduler` |
| Blackboard versionado, con schema y dueño por clave | `systems/coordination/blackboard.ts` |
| Diff de contratos OpenAPI y matriz de compatibilidad consumidor × versión | `systems/contract-compatibility` |
| Change set con estados por operación, publicación tipo saga y reconciliación | `systems/change-sets` |
| Entorno de integración efímero (composición exacta de árboles) | `systems/integration-environments` |
| Verificación de sistema, aprobación ligada a la composición y entrega coordinada | `platform/harness-factory/coordination.ts` |

```bash
hdp task dag TASK-0001                 # contrato → proveedor → consumidor → integración
hdp run TASK-0001                      # el plan sale del grafo; un paso por nodo
hdp integration approve                # una persona aprueba los comandos de integración
hdp changeset prepare RUN-0001         # un commit por repositorio, en las copias de HDP
hdp changeset verify CHANGE-0001       # contratos, matriz e integración en composición exacta
hdp changeset matrix CHANGE-0001
hdp changeset approve CHANGE-0001      # se niega si la evidencia ya no corresponde
hdp changeset publish CHANGE-0001      # ramas y PR en orden de dependencias; nunca fusiona
hdp changeset reconcile CHANGE-0001    # tras un fallo parcial: consulta antes de repetir
hdp changeset abandon CHANGE-0001      # retira solo lo que HDP propuso
```

No hay transacción distribuida entre repositorios: cada operación tiene su estado, y un fallo a
medias deja el change set en `partially_applied` hasta que `reconcile` averigua qué ocurrió.
Hoy la publicación crea la rama `hdp/<tarea>` en el repositorio local registrado y un registro
local de PR; no se envía nada a un remoto (D-16 en el backlog).

**MVP 9 — Extensible Platform**: una distribución especializada sin tocar el núcleo.

| Capacidad | Dónde |
|---|---|
| Packs declarativos (solo YAML y Markdown): Java, TypeScript, Python y fundamentos | `packs/` |
| Manifiesto, cargador y resolver de packs; activación por repositorio | `platform/packs` |
| Adaptadores de ecosistema (npm, Maven, Gradle) | `adapters/languages` |
| SDK de plugins: protocolo `hdp-extension/1` y suite de conformidad | `platform/plugin-sdk` |
| Host de plugins aislado, registro de extensiones y ciclo de vida | `platform/plugins` |
| Capas de configuración con autoridad, overlays e inspector | `platform/configuration` |
| Políticas declarativas, `harness.lock`, fábrica de harness, export/import | `platform/harness-factory/extensions.ts` |

```bash
hdp pack list                          # qué packs hay, cuáles aplican a cada repositorio
hdp pack install ./company/standards   # solo si resuelve con lo que ya está
hdp pack resolve                       # por qué una composición no resuelve
hdp plugin add ./plugins/ts-outline    # se copia; no se ejecuta ni se activa
hdp plugin audit examples/ts-outline   # qué es, qué pide y qué indicios hay en su texto
hdp plugin test examples/ts-outline    # conformidad, incluidos los casos del analizador que reemplaza
hdp plugin enable examples/ts-outline  # un ejecutable arbitrario exige contenedor o --trusted
hdp config explain tools.maxCallsPerTask   # qué capa fijó el valor y qué intentos se rechazaron
hdp config validate
hdp policy add company/policies/security.yaml
hdp skill add company/skills/company-java
hdp harness create acme-java --packs foundations/software-engineering,languages/java
hdp harness validate                   # resuelve, cabe en el contexto y coincide con su lock
hdp harness profile-context            # qué ocupa el harness antes del contenido de la tarea
hdp harness build                      # escribe harness.lock
hdp harness status                     # deriva respecto del lock (bloquea los runs)
hdp harness export ../dist/acme-java   # reproducible, sin secretos, documentos ni aprobaciones
hdp harness import ../dist/acme-java   # los plugins llegan apagados y las tools sin conectar
```

Un usuario o una sesión pueden endurecer un control, no relajarlo: si lo intentan, HDP no
arranca y `hdp config explain` muestra el intento. El pack de Java está verificado en
análisis, inventario, políticas y propuesta de perfil; la ejecución de sus comandos no se ha
probado con un JDK real (D-21 en el backlog). Las decisiones están en
[ADR-004](docs/adr/004-extension-api.md).

**MVP 10 — Continuous Technology Lifecycle**: mantenimiento coordinado de un sistema, sin
modelo y sin fusionar nada.

| Capacidad | Dónde |
|---|---|
| SBOM CycloneDX por repositorio o sistema, con su cobertura declarada | `technology/sbom` |
| Grafo compartido de dependencias y exposición a un advisory | `technology/shared-graph` |
| Estado de soporte (fin de vida, solo seguridad, desconocido) | `technology/lifecycle`, `adapters/lifecycle` |
| Hallazgos de cadena de suministro y excepciones que vencen | `technology/supply-chain` |
| Propuestas de actualización y recetas declarativas | `technology/upgrades` |
| Cambios por lotes: canario, olas, verificación y entrega | `systems/batch-changes`, `platform/harness-factory/lifecycle.ts` |

```bash
hdp sbom generate --output sbom.json   # qué resuelve el sistema, y qué no pudo cubrir
hdp deps graph rate-limiter            # quién lo usa, en qué versión y cómo
hdp security impact --id GHSA-xxxx --package rate-limiter --vulnerable '<2.8.5'
                                       # repositorios afectados: 0 consultas, 0 llamadas a modelo
hdp security system                    # una consulta por versión distinta, no por repositorio
hdp lifecycle report                   # runtimes y dependencias sin soporte o deprecadas
hdp provenance verify                  # origen, integridad, scripts; y lo que no se verificó
hdp deps approve rate-limiter@2.8.4 --advisory GHSA-xxxx --reason "..." --expires 2026-12-20
hdp upgrade discover                   # qué mover, a qué versión y por qué
hdp upgrade plan rate-limiter --id GHSA-xxxx --vulnerable '<2.8.5'
hdp upgrade apply BATCH-0001           # siguiente cohorte; el canario va primero
hdp upgrade skip BATCH-0001 --repo gateway --reason "necesita su propia migración"
hdp upgrade verify BATCH-0001          # ¿la evidencia sigue vigente?
hdp upgrade deliver BATCH-0001         # deja los cambios en el árbol de trabajo, sin commit
```

Un canario que falla detiene el lote y no se puede omitir. Una excepción acepta advisories
concretos en una versión exacta, tiene dueño, motivo y fecha, y deja de valer sola. La
entrega nunca crea commits, ramas, merges ni despliegues. El SBOM es de código fuente y no
se verifican firmas ni procedencia (L-92, L-94); Renovate y OpenRewrite no están integrados
(D-26). Las decisiones están en [ADR-013](docs/adr/013-technology-lifecycle.md).

**MVP 11 — Self-Evolving Skills**: aprendizaje fuera de línea, acotado y evaluado.

| Capacidad | Dónde |
|---|---|
| Versiones de skills, estados y selección según tecnología | `learning/skills`, `platform/harness-factory/skill-router.ts` |
| Experiencias a partir de runs, con permiso por repositorio | `learning/experience` |
| Dataset por escenarios con holdout fijo | `learning/dataset` |
| Optimizador reflexivo y guardián de propuestas | `learning/optimizer` |
| Evaluación por repetición y reglas de decisión | `learning/evaluation`, `platform/harness-factory/learning.ts` |
| Memoria con namespaces, procedencia y estados | `learning/memory` |
| Grafo de dependencias de conocimiento | `learning/knowledge-graph` |

```bash
hdp learning allow orders --share system   # sin esto no se recolecta nada de ese repositorio
hdp learning collect                       # runs terminados → experiencias, una vez cada uno
hdp learning dataset clean-code            # cómo se reparten: entrenamiento, validación, holdout
hdp skill optimize clean-code              # un candidato (SKV-0002); no se instala ni se carga
hdp skill evaluate SKV-0002                # repite el holdout con la versión instalada y con él
hdp skill promote SKV-0002                 # solo una persona, solo si la evaluación sigue vigente
hdp skill rollback clean-code --reason "…" # restaura los archivos exactos de la versión anterior
hdp skill history clean-code               # versiones, evaluaciones y quién hizo qué
hdp memory add --namespace repository:orders --category decision --summary "…" --content "…"
hdp memory search "overlap" --task TASK-0001   # solo los namespaces de la tarea
hdp knowledge refresh                      # ¿cambió algo de lo que dependen skills y memoria?
hdp knowledge graph
```

El optimizador solo ve los escenarios de entrenamiento y solo puede proponer el cuerpo de
una skill. Un candidato se compara con la versión instalada repitiendo los escenarios
apartados desde los commits exactos, en copias aisladas; el veredicto es del motor. Una
regresión lo rechaza, una repetición que no se pudo completar deja la evaluación inconclusa,
y promover exige que la evaluación siga describiendo el mismo texto, la misma versión
instalada, las mismas políticas y el mismo modelo. El pipeline tiene su propio presupuesto
(`skills.optimization.trainingBudget`). La memoria verificada y pertinente entra al contexto
de la tarea, marcada como recuerdo y con presupuesto propio (`context.memory`). El
optimizador no envía experiencias a un modelo fuera de la máquina salvo
`skills.optimization.allowExternalModel: true`. SkillOpt no está integrado (D-32) y nada de
esto se ha ejecutado con un modelo real (D-37). Las decisiones están en
[ADR-010](docs/adr/010-scoped-learning-and-skill-evaluation.md).

**MVP 12 — Meta-Harness**: medir cambios al propio harness antes de instalarlos, y auditar
la instalación.

| Capacidad | Dónde |
|---|---|
| Experimentos: candidato contra configuración en uso, ablations y canario | `meta-harness/experiments`, `platform/harness-factory/meta.ts` |
| Promoción, rollback y versiones de `harness.yaml` | `meta-harness/promotion` |
| Diagnóstico de trayectorias y perfil de tokens con harness tax | `meta-harness/diagnostics` |
| Incidentes de producción: reproducción en copia y tarea de corrección | `meta-harness/feedback`, `platform/harness-factory/feedback.ts` |
| Mantenimiento, copia del estado y auditoría de invariantes | `meta-harness/self-maintenance`, `platform/harness-factory/maintenance.ts` |
| Benchmarks de eficiencia, escalabilidad 1→N y tecnología | `benchmarks/efficiency`, `benchmarks/scalability`, `benchmarks/technology` |

```bash
hdp experiment ablations                   # mecanismos que se pueden apagar para medirlos
hdp experiment ablate no-skills            # registra el experimento; el reparto de escenarios queda fijo
hdp experiment create experimento.yaml     # o una hipótesis propia: un cambio a harness.yaml
hdp experiment run EXP-0001                # repite el holdout con ambas configuraciones (0 elegible, 9 rechazado, 10 inconcluso)
hdp experiment run EXP-0001 --development # informa; no sirve para promover
hdp experiment promote EXP-0001            # solo una persona, solo con un resultado vigente
hdp harness versions
hdp harness rollback --reason "…"          # restaura el texto exacto que la promoción reemplazó
hdp diagnose                               # a qué componente se atribuye cómo terminó cada run
hdp profile tokens [--task TASK-0001]      # por fase, repositorio, modelo, propósito y tipo de contenido
hdp incident import incidente.yaml         # lo observado, sin credenciales; el check propuesto se guarda aparte
hdp incident reproduce INC-0001            # corre el check en una copia: código de salida ≠ 0 lo reproduce
hdp incident contract INC-0001 --write     # deja el check en el repositorio para revisarlo y hacer commit
hdp incident contract INC-0001             # con el check ya en un commit: crea la tarea, que no puede tocarlo
hdp incident verify INC-0001               # el mismo check, sin cambios, sobre el repositorio de ahora
hdp maintenance report                     # lo obsoleto, redundante o poco confiable; no cambia nada
hdp maintenance clean                      # borra solo copias de repeticiones bajo el directorio de estado
hdp maintenance backup && hdp maintenance verify-backup RUTA
hdp audit system                           # 15 controles sobre el estado (0 certificado, 9 falla, 10 no verificable)
hdp eval run efficiency [--without context.mapTokens] [--repetitions N]
hdp eval run scalability [--sizes 1,10,100]
hdp eval run technology
```

Un candidato es un cambio a `harness.yaml` (o una ablation con nombre). Se mide contra la
configuración en uso repitiendo, con cada una, los escenarios apartados al registrar el
experimento: desde los commits exactos, en copias, con presupuesto propio
(`metaHarness.experiments.budget`). El resultado trae intervalo de confianza de la tasa de
éxito y de la diferencia de tokens. Una regresión de calidad, de seguridad (incluido relajar
un control, que se rechaza sin repetir nada) o de contabilidad lo rechaza aunque ahorre; una
repetición que no se pudo completar lo deja inconcluso. Un experimento no puede cambiar los
ajustes que lo juzgan. Promover exige un resultado elegible sobre el holdout que siga
describiendo la misma configuración, las mismas políticas y el mismo modelo; conserva los
comentarios del archivo y reconstruye `harness.lock`. Lo promovido se puede volver a medir, y
si ya no se sostiene se recomienda el rollback: nunca se ejecuta solo.

La auditoría no certifica lo que no puede comprobar. En macOS una instalación por defecto
certifica después de `hdp harness build` (fija el harness) y `hdp maintenance backup` (da algo
con que comparar el journal); con un proveedor `monitored` consentido o sin aislamiento real
termina `not-certified` ([ADR-019](docs/adr/019-tamper-evident-journal-and-certification.md)).
Todas las cifras de experimentos y
benchmarks salen del proveedor determinista guionizado: nada de esto se ha ejecutado con un
modelo real (D-37), la suite de eficiencia tiene 6 tareas y no las 300 de la especificación
(D-38), y no hay adaptadores de plataformas de incidentes ni de telemetría (D-36). Las
decisiones están en [ADR-015](docs/adr/015-independent-evaluation-before-promotion.md) y la
auditoría de la v9.0 completa en [`docs/audit-v9.0.md`](docs/audit-v9.0.md).

## Requisitos

Node.js 26 o superior (ejecuta TypeScript directamente y trae SQLite), pnpm y git.
Para usar un modelo real hace falta un CLI con suscripción en el que hayas iniciado sesión:
`claude` (proveedores `claude-code` y `claude-code-agent`) o `codex` (`codex` y
`codex-agent`). HDP no usa claves de API. En macOS el código candidato se ejecuta
confinado por el sistema operativo; Docker es opcional
([ADR-016](docs/adr/016-verification-sandbox.md)).

```bash
pnpm install
pnpm check     # tipos + lint
pnpm test      # unitarias, arquitectura, adversariales y E2E (no gasta tokens)
```

## Usarlo desde Claude Code o Codex

El uso previsto es seguir con el agente que ya usas. HDP se suma a su sesión como un servidor
MCP y unas pocas líneas en su archivo de instrucciones.

```bash
alias hdp="node $(pwd)/apps/cli/main.ts"

cd mi-proyecto
hdp init --agent claude-code     # o codex: acceso, harness.yaml, perfil propuesto e integración
hdp quality approve mi-proyecto  # tú apruebas con qué checks se juzga un cambio
claude                           # trabajas como siempre
```

Desde ahí el agente tiene seis herramientas, y con ellas dos formas de trabajar:

| Herramienta | Qué hace |
|---|---|
| `task_open` | Abre una tarea para lo que pediste: la clasifica (complejidad, riesgo) y fija su alcance |
| `task_context` | Las reglas del proyecto, el contrato de la tarea y el código que importa, dentro de un presupuesto de tokens |
| `task_verify` | Verifica los archivos como están: alcance, checks del repositorio y pruebas. Responde PASSED, FAILED o ERROR |
| `task_delegate` | Entrega la tarea entera al runtime de HDP (ver abajo) |
| `dependency_check` | Evalúa un paquete antes de añadirlo: existencia, vulnerabilidades, licencia, soporte |
| `docs_resolve` | Documentación de un paquete en la versión exacta que el repositorio resuelve |

- **Integrado.** El agente edita. Abre la tarea, cambia el código y pide `task_verify`; el
  trabajo está hecho solo cuando HDP responde PASSED. El veredicto sale de ejecutar los
  checks, no de lo que el agente diga.
- **Delegado.** El agente llama a `task_delegate` y HDP ejecuta la tarea en una copia
  aislada, con el agente de `agents.runs` y dentro del presupuesto de la tarea. El resultado
  queda esperando: lo ves con `hdp run patch RUN-0001` y lo aplicas con `hdp apply RUN-0001`.

Lo que conviene saber:

- `hdp integrate` escribe archivos del proyecto que puedes leer (`.mcp.json` y
  `.claude/settings.local.json`, o `.codex/config.toml`, más un bloque en `CLAUDE.md` o
  `AGENTS.md`). `hdp integrate <agente> --remove` quita exactamente lo que puso, y
  `hdp integrate` sin argumentos muestra qué está integrado.
- Por defecto las herramientas de HDP corren sin que el agente pregunte cada vez. Con
  `--ask`, pregunta.
- Codex solo lee la configuración de un proyecto en el que confías: la primera vez abre
  `codex` ahí y acepta.
- Ninguna herramienta aprueba, aplica, concede acceso ni amplía un presupuesto. Eso lo
  escribes tú (ver «Lo que decide una persona»).
- HDP no ve lo que tu agente gasta por su cuenta en la conversación. Mide y limita lo que
  ejecuta él mismo: el modo delegado.

Con `hdp init --agent opencode --model proveedor/modelo` se integra también OpenCode; el modelo
se nombra porque el que trae por defecto puede estar vetado por la cuenta (`opencode models`
lista los disponibles).
Gemini se usa con Antigravity (`agy`): `hdp init --agent agy` deja el proyecto listo. Como `agy`
guarda sus servidores MCP en tu configuración y no en el proyecto, HDP solo imprime el comando
`agy mcp add` y lo ejecuta si pasas `--register` (`--remove` quita el que registró). Para una
tarea sin nadie en el teclado, `hdp agy "texto"` lanza `agy -p` con las herramientas de HDP
permitidas solo para esa ejecución. Los hooks de la carpeta solo corren si confías en ella.
En todas las integraciones se rechaza que el agente escriba comandos `hdp` que son tuyos
(`approve`, `apply`, `quality approve`, `budget expand`…): con un hook en Claude Code, Codex y agy, y
con reglas de permiso de `opencode.json` en OpenCode. Claude Code, Codex y agy llevan además un hook de
fin de turno que, una sola vez, recuerda al agente llamar a `task_verify` si dejó una tarea sin verificar.

Los perfiles de `hdp run` y `hdp chat` son `economical` (un intento, sin reparaciones ni escalado),
`balanced`, `thorough` y `critical`. Con `economical` una corrida puede quedar sin terminar: es lo
que cuesta gastar menos.

## Pedírselo a HDP directamente

Sin un agente de por medio, HDP abre la tarea y la ejecuta con el CLI de `agents.runs`:

```bash
hdp run "corrige el solape de reservas" --repo mi-proyecto --profile thorough
hdp chat                    # una petición por línea; /apply, /patch, /budget, /profile, /exit
```

`--profile` sube el cuidado de la tarea: `thorough` exige al menos riesgo medio y `critical`
riesgo alto (checks más estrictos y tu aprobación). Nunca baja el riesgo que HDP encontró. El
resultado queda en una copia aislada hasta que lo aplicas.

El diseño y las pruebas contra los CLI reales están en
[ADR-021](docs/adr/021-agent-sessions.md).

## Uso desde la terminal

```bash
alias hdp="node $(pwd)/apps/cli/main.ts"

# Dentro de un repositorio suelto: no hace falta manifiesto
hdp init --access write
hdp task create "fix the off-by-one bug" --repo my-repo
hdp infer --task TASK-0001 --prompt "why does it fail?"
hdp budget show TASK-0001

# Varios repositorios
hdp workspace init --id scheduling
hdp repo add ./repos/core --access write
hdp repo add ./repos/bff                      # lectura por defecto
hdp task create "change the reservation contract" --write core --verify bff --max-tokens 60000
hdp workspace snapshot --task TASK-0001
hdp audit --task TASK-0001
```

`hdp --help` lista todos los comandos. Todos aceptan `--json`. Códigos de salida: `2` uso o
configuración, `3` autorización denegada, `4` presupuesto agotado o bloqueado, `5` error del
proveedor, `6` rechazado por gobierno, `7` cancelado, `8` conflicto, `9` verificación fallida,
`10` no se pudo verificar.

El estado de ejecución vive fuera del workspace, en `~/.local/state/hdp/<workspace>/`
(`HDP_STATE_DIR` lo cambia), para que quede fuera del alcance de escritura de un agente.

## Usarlo con tu suscripción de Claude o de Codex

HDP no llama a un modelo por clave de API. La inferencia real pasa por el CLI en el que ya
iniciaste sesión con tu suscripción: `claude` o `codex`. Por defecto el proveedor es
`native-governed`, que no llama a ningún modelo y sirve para probar las garantías sin coste;
para trabajar de verdad se nombra un CLI en `harness.yaml`:

```yaml
apiVersion: hdp.io/v1
kind: Harness
agents:
  default: claude-code          # inferencias sueltas: clasificación, hdp infer
  runs: claude-code-agent       # el que cambia código en hdp run (o codex-agent)
  governance:
    monitoredConsent: [claude-code, claude-code-agent]
```

| Proveedor | CLI | Qué hace |
|---|---|---|
| `claude-code` | `claude` | Una inferencia sin herramientas |
| `claude-code-agent` | `claude` | Agente que lee y edita archivos en la copia aislada del run |
| `codex` | `codex` | Una inferencia |
| `codex-agent` | `codex` | Agente que ejecuta comandos y edita archivos en la copia aislada |

```bash
hdp doctor                 # qué CLI encontró y en qué modo admite cada proveedor
hdp run TASK-0001          # usa agents.runs
hdp run TASK-0001 --provider codex-agent
```

Un CLI es un agente externo: decide por dentro cuántas llamadas hace. Por eso **solo corre
en modo `monitored`** y necesita tu consentimiento explícito (`monitoredConsent`). Lo que HDP
sí hace con él:

- **Lo detiene donde termina el presupuesto de la tarea.** Con Claude lee cada turno; con
  Codex, que solo informa al final, estima las llamadas por los pasos que ve, así que puede
  terminar algo por encima.
- **Le da un presupuesto que alcanza.** Cada llamada de un CLI relee sus propias
  instrucciones (Claude ≈ 3.850 tokens, Codex ≈ 18.300) y el contexto que se le dio. El
  presupuesto de la tarea lo permite por cada llamada del tier, encima de lo del trabajo.
- **Trabaja en una copia aislada** y lo que cambia fuera del alcance se revierte. El
  veredicto lo da el motor de verificación, no el agente.

La misma corrección pequeña, medida el 2026-12-02: Claude la terminó y verificó con 22.297
tokens; Codex, con 175.868, casi todo relectura de caché. Los detalles están en
[ADR-018](docs/adr/018-subscription-clis.md) y [ADR-005](docs/adr/005-inference-providers.md).

## Lo que decide una persona

```bash
hdp grant list                               # qué se concedió y a quién
hdp repo revoke my-repo --access write       # quitar un permiso
hdp budget unblock TASK-0001 --reason "..."  # abrir un presupuesto bloqueado por un incidente
hdp maintenance backup                       # copia verificable del estado
hdp audit system                             # los 15 controles; código 10 si no certifica
```

Si trabajan varias personas, `governance.separationOfDuties` hace que quien produjo algo no
lo apruebe ([ADR-020](docs/adr/020-separation-of-duties.md)). Está apagado por defecto y la
identidad es la cuenta del sistema operativo: no se autentica.

```yaml
governance:
  separationOfDuties:
    decisions: [delivery, change-set, skill-promotion, harness-promotion]
```

## Garantías que hace cumplir el MVP 1

- Ninguna inferencia empieza sin una reserva aprobada contra todos los límites aplicables.
- T0 significa cero inferencias, incluida la clasificación.
- Un fallo o cancelación con uso desconocido deja la reserva como `uncertain`: no se libera.
- Los tokens de caché cuentan en el presupuesto bruto y nunca se cuentan dos veces.
- Registrar o descubrir un repositorio no concede acceso; escribir requiere un grant explícito.
- Un agente no puede concederse permisos, ampliar su presupuesto ni cambiar políticas.
- El consumo de una tarea local no depende de cuántos repositorios estén registrados.

Las decisiones de diseño están en [`docs/adr/`](docs/adr/).
