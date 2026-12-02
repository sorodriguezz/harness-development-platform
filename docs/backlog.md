# Backlog: decisiones pendientes, límites y mejoras

Registro acumulado durante la implementación. Cada entrada indica el MVP donde apareció.
`D-` son decisiones que debe tomar el responsable del proyecto, `L-` límites conocidos de lo
implementado y `M-` mejoras o correcciones propuestas.

## Decisiones pendientes

| ID | MVP | Decisión | Supuesto aplicado mientras tanto |
|---|---|---|---|
| D-01 | 1 | Licencia, nombre público y modelo de distribución | `private: true`, sin licencia, nombre `hdp` |
| D-02 | 1 | ¿Habrá un proveedor de inferencia `strict` real (API con clave o modelo local)? | Solo `claude-code` en modo `monitored` |
| D-03 | 1 | Plataformas soportadas | Probado solo en macOS |
| D-04 | 1 | Presupuestos por tier (T0–T6) y cuotas | Valores de partida de la especificación, sin calibrar |
| D-05 | 2 | Commits y estrategia de ramas para los MVP 2–12 | No se ha hecho ningún commit después del MVP 1 |
| D-06 | 2 | Aislamiento exigido para ejecutar checks: ¿`process` basta o se exige `container`? ¿Qué imagen con el toolchain? | Por defecto `process` (no es frontera de seguridad). `container` existe y funciona, pero necesita una imagen local |
| D-07 | 2 | Quién puede aprobar una entrega verificada: ¿basta el mismo usuario que lanzó el run o se exige otra persona (separación de funciones) a partir de cierto riesgo? | `hdp approve` existe (MVP 6) y liga la aprobación al contenido verificado; lo decide el usuario local, sin segundo aprobador |
| D-08 | 3 | Materializar repositorios remotos: qué credenciales y qué hosts se autorizan | Solo se ha probado con orígenes locales; el clon usa el git del usuario y no pide credenciales (`GIT_TERMINAL_PROMPT=0`) |
| D-09 | 4 | Adaptador de Context7 (u otro índice de documentación versionada): requiere decidir acceso y credenciales | Existe el puerto `DocumentationSource` y la resolución desde el paquete instalado; no hay adaptador externo |
| D-10 | 4 | Activar el modo `online` de Technology Intelligence y qué registries/mirrors se autorizan | Por defecto `offline`: no se contacta ninguna fuente. En `online` se envían nombres de paquetes públicos a registry.npmjs.org y osv.dev; los de `privateScopes` nunca |
| D-11 | 6 | Presupuesto y permisos del agente real (`claude-code-agent`): en la prueba real gastó 24.549 tokens en una corrección T2 autorizada con 15.000. ¿Se sube el presupuesto de los tiers para agentes externos, se limita su uso a ciertos tiers o se espera a un proveedor `strict` (D-02)? | Se ejecuta solo con consentimiento explícito en `harness.yaml`; el exceso se registra como incidente y bloquea nuevas inferencias de la tarea |
| D-12 | 6 | Entrega del resultado de un run: hoy `hdp apply` deja el cambio en el árbol de trabajo sin commit. ¿Debe HDP crear rama y commit locales? | No se crea rama ni commit; lo hace el usuario |
| D-13 | 7 | Aislamiento exigido a Code Mode y a las herramientas CLI: ¿basta un proceso restringido o se exige contenedor? (va junto a D-06) | Code Mode corre en un proceso Node con el modelo de permisos y sin entorno; las herramientas CLI, como procesos del host con entorno mínimo |
| D-14 | 7 | Almacén de secretos para las conexiones (Vault, llavero del sistema, etc.) | Solo referencias `env://NOMBRE`, resueltas al llamar; cualquier otro esquema se rechaza |
| D-15 | 7 | Conectar el servidor MCP de HDP al agente real (`claude-code-agent`) para que sus únicas herramientas sean las de HDP. Requiere una verificación real que consume suscripción | El servidor existe y está probado con el cliente propio; el adaptador de Claude no lo usa todavía |
| D-16 | 8 | Adaptador de un host de código real (GitHub/GitLab) para publicar ramas y PR: qué credenciales (GitHub App, token), qué repositorios y qué permisos | Host local: las ramas se crean en el repositorio local registrado (sin tocar su árbol ni su rama actual) y los PR son registros en el directorio de estado. Nada sale de la máquina |
| D-17 | 8 | Quién aprueba un change set: ¿una aprobación para toda la composición o una por dueño de repositorio (CODEOWNERS)? (va junto a D-07) | Una sola aprobación del usuario local, ligada a la composición verificada |
| D-18 | 8 | Entorno de integración con servicios reales (Docker Compose / Testcontainers): qué imágenes y qué aislamiento (va junto a D-06) | Composición de árboles de archivos en un directorio efímero, con checks ejecutados en el sandbox configurado; la evidencia declara que no se levantaron servicios |
| D-19 | 8 | Verificadores de contratos externos (oasdiff, Buf, Schema Registry, Pact) | Comparador propio de OpenAPI. Un contrato de otro tipo que cambia bloquea con `error`: su compatibilidad es desconocida |
| D-20 | 8 | Identidad y firma de los commits que HDP crea en sus copias | `coordination.commitAuthor` o la identidad de git; sin firma GPG |
| D-21 | 9 | Instalar JDK y Maven (o Gradle) en la máquina de desarrollo/CI para verificar de verdad el pack de Java | La ejecución de los comandos del perfil Java se prueba con un doble (`tests/support/fake-jvm-toolchain/mvn`) que no compila ni ejecuta nada; el resto del pack sí está verificado |
| D-22 | 9 | Aislamiento exigido a plugins que son ejecutables arbitrarios: ¿solo contenedor, o se admite confianza explícita? (va junto a D-06 y D-13) | Sin contenedor disponible se rechazan, salvo `hdp plugin enable --trusted`, que queda registrado como `trusted-process` |
| D-23 | 9 | Distribución de packs y plugins de terceros: registry, firma y política de confianza | Solo packs incorporados (`packs/`) y directorios copiados a `.harness/packs` y `.harness/plugins`; integridad por digest en `harness.lock`, sin firma |
| D-24 | 9 | Dónde vive el perfil de organización y quién puede cambiarlo | `HDP_ORGANIZATION_PROFILE`, `HDP_USER_PROFILE` y `HDP_CONFIG_OVERRIDES`: quien controla el entorno del proceso controla esa capa |
| D-25 | 9 | Fuentes de registry y advisories para la JVM (Maven Central, OSV ecosistema Maven) en modo `online` (va junto a D-10) | El inventario Maven/Gradle es local; no hay adaptador de registry ni de advisories para la JVM |
| D-26 | 10 | Adoptar Renovate (propuestas de update) y OpenRewrite (migraciones con análisis sintáctico) como adaptadores, o mantener los equivalentes propios. OpenRewrite necesita una JVM (va junto a D-21) | Planificador propio sobre el grafo compartido y recetas declarativas de reemplazo de texto |
| D-27 | 10 | Permitir consultar endoflife.date en modo `online`, y qué productos se le preguntan (solo los mapeados en configuración; nunca nombres de paquetes del repositorio) | Datos de ciclo de vida en `.harness/lifecycle.yaml`, mantenidos por una persona. El adaptador existe pero nunca se ha contactado el servicio |
| D-28 | 10 | Verificación de procedencia y firmas (Sigstore, npm provenance, SLSA): qué fuente y qué nivel exigir | No se verifica; el informe de cadena de suministro lo declara en `notVerified` |
| D-29 | 10 | Permitir que el gestor de paquetes se ejecute en el sandbox con red hacia un registry aprobado para regenerar lockfiles (necesario para pnpm, yarn, Gradle y cualquier cambio que altere dependencias transitivas) (va junto a D-06 y D-10) | HDP edita `package.json` y `package-lock.json` solo cuando la versión nueva tiene las mismas dependencias y el registry declara su integridad; en otro caso el repositorio queda `failed` con la acción sugerida |
| D-30 | 10 | Quién puede aprobar excepciones de seguridad y por cuánto tiempo; si requieren una segunda persona | El usuario local; máximo `technology.exceptions.maxDays` (30), que un usuario o una sesión no pueden ampliar |
| D-31 | 10 | Cómo se entrega un lote: ¿cambios en el árbol de trabajo, o una rama y un PR por repositorio a través del `ChangeHost`? (va junto a D-16) | Cambios sin confirmar en el árbol de trabajo de cada repositorio; commit, push, merge y despliegue quedan a una persona |
| D-32 | 11 | Integrar SkillOpt detrás del puerto `SkillOptimizer` (necesita un entorno Python y validar su contrato y licencia) o mantener el optimizador propio | Optimizador reflexivo propio (`reflective`); cualquier otro valor de `skills.optimization.provider` se rechaza |
| D-33 | 11 | Quién concede el permiso de aprendizaje y quién promueve una skill: ¿el mismo usuario que lanzó la optimización o una segunda persona? ¿Se permite aprender más allá del sistema (organización)? (va junto a D-07) | El usuario local; el alcance máximo de lo aprendido es el sistema del repositorio |
| D-34 | 11 | Con qué proveedor se optimiza y se evalúa. El optimizador envía al modelo texto de experiencias (objetivos, hallazgos) y cada evaluación repite escenarios completos: con `claude-code` eso sale de la máquina y gasta suscripción | Solo se ha ejecutado con `native-governed` guionizado; ninguna llamada real |
| D-35 | 11 | Umbrales de promoción: tamaño mínimo del holdout, repeticiones por escenario, ahorro mínimo de tokens, y si un empate en correctitud con ahorro basta | `minHoldout` 2, una repetición por variante, `minTokenSaving` 0,1; el empate con ahorro ≥ 10 % es elegible |
| D-36 | 12 | Adaptadores de retroalimentación de producción: plataforma de incidentes (PagerDuty, Sentry, Jira…), OpenTelemetry y Prometheus. Requieren credenciales y decidir qué datos de producción pueden entrar | Un informe `IncidentReport` en un archivo, escrito o exportado por una persona; nada se consulta fuera |
| D-37 | 12 | Ejecutar experimentos y benchmarks con un modelo real: con qué proveedor, cuántas tareas y repeticiones, y cuánto de la suscripción se le asigna. Cada escenario se repite dos veces por experimento | Nunca se ha hecho: todas las cifras de experimentos y benchmarks son del proveedor determinista guionizado y solo prueban el mecanismo |
| D-38 | 12 | Engineering Efficiency Benchmark de 300 tareas: construirlo, adoptar uno externo o acotar el objetivo | Suite semilla de 6 tareas pequeñas en un repositorio JavaScript |
| D-39 | 12 | Umbrales de un experimento (`minHoldout`, `holdoutRatio`, `canaryScenarios`, `minTokenSaving`, repeticiones) y quién promueve un cambio al harness: ¿el mismo usuario que lo midió o una segunda persona? (va junto a D-07, D-33 y D-35) | `minHoldout` 2, mitad de los escenarios en holdout, un canario, ahorro mínimo 5 %, una repetición; promueve el usuario local |
| D-40 | 12 | Qué se exige para que `hdp audit system` certifique una instalación: ¿`harness.lock` obligatorio, sandbox de contenedor obligatorio, proveedor `strict`, journal firmado? | Certifica solo si los 15 controles pasan; sin lockfile o con sandbox de proceso el veredicto es `not-certified` y el código de salida 10 |
| D-41 | 12 | Integrar optimizadores que propongan candidatos de configuración o de prompts (DSPy, GEPA, ACE), detrás de la misma evaluación | No hay: un candidato lo escribe una persona o es una ablation con nombre |
| D-42 | 12 | Destino, frecuencia y retención de las copias del estado, y quién puede restaurar | `hdp maintenance backup` copia a `<estado>/backups/<fecha>` o a la ruta que se indique; restaurar es manual |
| D-43 | 12 | Declarar la v9.0 implementada. La auditoría (`docs/audit-v9.0.md`) no lo hace: lista qué es equivalente local, parcial o pendiente de otra decisión | No se declara |

## Límites conocidos

| ID | MVP | Límite |
|---|---|---|
| L-01 | 1 | El Claude CLI solo puede correr en modo `monitored`: HDP admite la invocación, no cada turno interno |
| L-02 | 1 | La suite no llama al Claude real; usa resultados capturados del CLI 2.1.333. Hay que repetir el spike al actualizar el CLI |
| L-03 | 1 | La estimación de entrada para `claude-code` es heurística (caracteres/3 + 700 fijos) |
| L-04 | 1 | El tope de salida incluye *thinking*; un tope ajustado puede truncar el turno y provocar reintentos |
| L-05 | 1 | Sin grafo de sistema, los consumidores fuera del alcance declarado son desconocidos |
| L-06 | 1 | La clasificación de categoría es por palabras clave (español e inglés) |
| L-07 | 1 | Dos clones locales del mismo repositorio, sin manifiesto, comparten estado; los forks sin remoto comparten identidad |
| L-08 | 1 | El arranque del CLI depende del caché de compilación de Node (0,8 s en frío, 0,3 s después) |
| L-09 | 1 | El journal de eventos no tiene retención ni paginación (`hdp audit` devuelve hasta 1.000) |
| L-10 | 1 | Los grants no se pueden revocar desde el CLI (el modelo sí lo contempla) |
| L-11 | 1 | Un repositorio eliminado del manifiesto permanece en el estado |
| L-12 | 1 | Solo se gobiernan tokens y llamadas a modelo; no coste en USD, tiempo ni llamadas a herramientas |
| L-13 | 1 | Solo existe cuota de workspace; no por usuario ni por organización |
| L-14 | 2 | La mutación integrada solo cambia operadores de frontera (`<`, `<=`, `>`, `>=`) a nivel de texto, en lenguajes tipo C y con espacios alrededor |
| L-15 | 2 | Complejidad, duplicación y cobertura no están integradas: se declaran como comandos del perfil de calidad |
| L-16 | 2 | Un criterio de aceptación se enlaza con checks por «capacidades de verificación», no con casos de test concretos |
| L-17 | 2 | `environment.link` enlaza `node_modules` del árbol del usuario; su contenido no forma parte del digest del candidato |
| L-18 | 2 | Las especificaciones se validan estructuralmente; no se detectan contradicciones semánticas entre requisitos |
| L-19 | 2 | `hdp quality init` solo detecta proyectos Node (`package.json`) |
| L-20 | 2 | El sandbox de contenedor está probado con una imagen alpine local (aislamiento), no con un toolchain real dentro |
| L-21 | 2 | Un check que agota su tiempo se reporta como «no verificado», no como fallo del código |
| L-22 | 2 | Las skills se seleccionan y se mide su coste, pero aún no se inyectan en ninguna inferencia (llega con Context OS y el runtime) |
| L-23 | 2 | No hay revisor semántico (G5) ni caché de verificación incremental (§7.6) |
| L-24 | 3 | Los consumidores no declarados se infieren por coincidencia textual de rutas literales del contrato OpenAPI: puede haber falsos positivos y negativos. No hay análisis AST/LSP/SCIP |
| L-25 | 3 | El descubrimiento estático de dependencias solo lee `package.json`. No hay Maven/Gradle, Compose, Kubernetes, CI ni trazas OpenTelemetry |
| L-26 | 3 | No hay Version Topology (qué versión está desplegada en cada ambiente); un snapshot describe código fuente, no despliegues |
| L-27 | 3 | El estado `conflicting` de una relación no se calcula, y `stale` solo aparece si un repositorio deja de estar disponible (los grants no se revocan, L-10) |
| L-28 | 3 | Los contratos se declaran en el manifiesto; no se descubren solos. Solo OpenAPI aporta «superficie» para buscar consumidores |
| L-29 | 3 | La materialización admite sparse-checkout pero no clon parcial por blobs; no trata submódulos ni LFS |
| L-30 | 3 | No hay Ownership Resolver (CODEOWNERS) ni importación desde catálogos (Backstage) u organizaciones |
| L-31 | 4 | El inventario solo lee npm (`package-lock.json` v2/v3 y `pnpm-lock.yaml` v9). `yarn.lock`, Maven, Gradle, PyPI, Cargo y Go se listan como no legibles y hacen que la verificación quede «no verificada» si cambian |
| L-32 | 4 | En la admisión, las dependencias transitivas se examinan un solo nivel (las declaradas por el paquete); no se resuelve el grafo real en una instalación aislada |
| L-33 | 4 | Los wrappers de la guardia de instalación (modo `process`) se pueden esquivar con una ruta absoluta. El control real es el check `TECH-DEPS` de `hdp verify` y el modo `container`, que no tiene red |
| L-34 | 4 | Los manifiestos de dependencias fuera de la raíz del repositorio (paquetes de un monorepo) no se cubren: la verificación queda «no verificada» |
| L-35 | 4 | No hay SBOM (CycloneDX/SPDX), VEX, política de licencias, verificación de firmas/procedencia ni fuente de ciclo de vida/EOL |
| L-36 | 4 | La comprobación de símbolos de API es una búsqueda por expresión regular en los `.d.ts` del paquete instalado; solo TypeScript/JavaScript |
| L-37 | 4 | Solo hay dos canales de versión (`latest-compatible`, `latest-stable`) y dos modos (`online`, `offline`); no hay LTS, `cached` ni `restricted` |
| L-38 | 5 | El índice de símbolos es léxico (expresiones regulares) para TypeScript/JavaScript, Python y Java. No resuelve tipos, despacho dinámico, reflexión ni código generado; no hay `findReferences` ni tests relacionados |
| L-39 | 5 | La recuperación ordena por coincidencia de términos entre la consulta y el nombre, firma y ruta del símbolo. No hay embeddings ni grafo de llamadas |
| L-40 | 5 | Los tokens de los fragmentos se estiman (caracteres/3); el conteo exacto lo hace el gateway al reservar. Con un proveedor de conteo exacto ambos coinciden; con `claude-code` no |
| L-41 | 5 | No hay compactación semántica (resumen con modelo): solo reducción determinista (deduplicación, offloading, masking, colapso de historia resuelta) |
| L-42 | 5 | El caché de prompt se limita a mantener un prefijo estable y a reportar su hash; no se gestionan puntos de caché específicos de cada proveedor |
| L-43 | 5 | En repositorios pequeños el contexto ensamblado puede ser mayor que «todo el código»: reglas, contrato y skills pesan más que el propio código. La comparación lo reporta tal cual |
| L-44 | 5 | Para que un repositorio aporte símbolos al contexto hace falta el permiso `index` además de `read`; si falta, se excluye y se indica el motivo |
| L-45 | 6 | Un agente externo en modo `monitored` no tiene techo de tokens: HDP admite la invocación, no cada turno. En la ejecución real una corrección de una línea usó 6 turnos y 24.549 tokens (reservados: 7.235) |
| L-46 | 6 | El alcance se impone por rutas, no por necesidad: el agente real añadió una validación no pedida en otro archivo permitido. El parche lo muestra, pero nada lo rechaza |
| L-47 | 6 | Con `claude-code-agent` los cambios fuera de alcance se revierten después de que el agente termina (comparando el árbol), no se impiden mientras edita. Trabaja sobre la copia aislada, nunca sobre el árbol del usuario |
| L-48 | 6 | Los pasos de un plan se ejecutan en serie y en el orden de sus dependencias; no hay ejecución paralela ni replanificación a mitad de run |
| L-49 | 6 | Un run interrumpido repite el intento en curso desde el último estado guardado: la inferencia que estaba en vuelo queda `uncertain` y se vuelve a pedir |
| L-50 | 6 | Un solo agente por run. No hay revisor ni especialistas; la especificación los deja como opción P2 «según evidencia» |
| L-51 | 6 | El protocolo de edición por archivo completo (`=== FILE … ===`) no sirve para archivos grandes; el tope de salida por defecto es 4.000 tokens |
| L-52 | 6 | La copia aislada parte del commit de referencia: el trabajo sin confirmar del usuario no entra, y `hdp apply` falla si el árbol cambió de forma incompatible |
| L-53 | 6 | La firma de un fallo se obtiene de las líneas que nombran fallos en la salida del check (formato de `node:test`, TAP y similares); con otros formatos dos fallos distintos pueden parecer el mismo |
| L-54 | 7 | Code Mode se aísla con un proceso Node bajo `--permission` (sin sistema de archivos, red, procesos hijos ni workers), sin entorno y sin generación de código desde cadenas. Node documenta que su modelo de permisos no es una frontera frente a código malicioso: es defensa en profundidad. El programa nunca tiene credenciales; cada llamada la autoriza el proceso padre. No hay modo contenedor (necesita una imagen local con Node) |
| L-55 | 7 | Una herramienta CLI se ejecuta como proceso del host con `PATH` y las variables declaradas; no se le restringe el sistema de archivos ni la red. `sideEffects: none` en un manifiesto es una declaración, no una garantía |
| L-56 | 7 | MCP: solo transporte stdio; sin HTTP, resources, prompts ni sampling. Las peticiones del servidor al cliente se rechazan. Los efectos de una tool MCP son `external` salvo que el usuario declare otra cosa en el manifiesto |
| L-57 | 7 | OpenAPI: cuerpos JSON, autenticación `bearer` o ninguna, referencias locales `$ref`. No hay adaptadores GraphQL, gRPC, bases de datos ni webhooks |
| L-58 | 7 | La validación JSON Schema cubre un subconjunto. Una tool cuyo schema usa algo fuera de él (`if/then`, `$ref`, `patternProperties`, `not`…) se registra pero no se puede llamar, y se indica por qué |
| L-59 | 7 | El descubrimiento de herramientas y la búsqueda en documentos son léxicos (coincidencia de términos), no semánticos |
| L-60 | 7 | Knowledge: Markdown, texto, JSON y YAML; PDF no. Para un agente se asume que el destino es un modelo externo; los adaptadores de modelo no declaran todavía si son locales |
| L-61 | 7 | El agente de protocolo del runtime (MVP 6) no usa herramientas durante un run. Las herramientas llegan a un agente por el servidor MCP de HDP o por la API de casos de uso |
| L-62 | 7 | La reconciliación automática necesita que el usuario declare una operación de consulta que reciba la clave de idempotencia. Sin ella, y si la operación no es idempotente, la decide una persona (`hdp journal resolve`). Una operación `intended` cuyo proceso murió se trata como dudosa |
| L-63 | 7 | En Code Mode cada llamada se identifica por programa y posición. Un programa cuyo orden de llamadas no es determinista puede no reconocer, al repetirse, lo que ya hizo |
| L-64 | 8 | Los pasos de un run se ejecutan de uno en uno. El scheduler admite concurrencia y se usa con ella en la verificación de sistema; ejecutar agentes en paralelo en workspaces aislados no está implementado |
| L-65 | 8 | Con un agente que edita en sitio (`claude-code-agent`), un archivo ya cambiado por un paso anterior se juzga con el alcance de la tarea: un paso posterior podría volver a tocarlo sin que se detecte. Con el agente de protocolo el alcance por paso es exacto |
| L-66 | 8 | El comparador de OpenAPI cubre un subconjunto: operaciones, parámetros, cuerpos y respuestas JSON, tipos, enums y `$ref` locales. Combinadores (`oneOf`/`anyOf`/`allOf`), referencias externas y cambios de seguridad se clasifican `unknown` |
| L-67 | 8 | El uso que un consumidor hace de un contrato se detecta léxicamente (rutas escritas como cadena o plantilla). Rutas concatenadas, clientes generados o SDK no se detectan y la celda queda `unknown`. El método HTTP no se establece |
| L-68 | 8 | Solo se comparan contratos OpenAPI. Protobuf, eventos, GraphQL, paquetes y base de datos no tienen verificador |
| L-69 | 8 | El entorno de integración es una composición de árboles de archivos: no hay servicios, base de datos, bus, health checks ni relojes controlados. Corre en el sandbox configurado, que por defecto no es una frontera de seguridad (D-06) |
| L-70 | 8 | Si una rama objetivo se mueve, el change set queda bloqueado. No hay rebase asistido: hay que ejecutar la tarea de nuevo sobre la base actual |
| L-71 | 8 | La rama publicada se llama `<prefijo><tarea>`. Si ya existe en otro commit, la publicación se rechaza. Publicar a un remoto no está implementado |
| L-72 | 8 | El DAG depende de lo que el grafo conoce: una relación no declarada ni detectada produce nodos independientes. Solo se avisa de los repositorios sin indexar |
| L-73 | 8 | Las fases expand/migrate/contract se verifican por change set. HDP no sigue la secuencia de fases entre change sets, ni el estado de despliegue por ambiente, ni ventanas de deprecación |
| L-74 | 8 | La compensación retira propuestas (cierra PR y borra ramas que siguen siendo las de HDP). No revierte nada fusionado y un change set `completed` no se puede abandonar |
| L-75 | 8 | Las notas de agentes en el blackboard existen por API y con permisos, pero el agente de protocolo del runtime aún no las escribe: los pasos posteriores reciben lo hecho por los anteriores a través del working set |
| L-76 | 8 | El presupuesto de la tarea se reparte en partes iguales entre los pasos que quedan, no ponderado por complejidad, y no hay reserva separada para coordinación o integración (hoy no consumen tokens: son deterministas) |
| L-77 | 9 | La verificación de un proyecto Java no se ha ejecutado con un JDK real (D-21). Las plantillas de perfil proponen comandos de Maven/Gradle que nunca se han corrido aquí |
| L-78 | 9 | El guardia de instalación de dependencias cubre npm, pnpm y yarn. Un build de Maven o Gradle puede descargar dependencias sin pasar por la admisión |
| L-79 | 9 | La resolución de documentación desde el paquete instalado solo entiende `node_modules`; para la JVM no hay equivalente |
| L-80 | 9 | Dos tablas siguen fuera de los packs: las extensiones que escanea el grafo del sistema y los manifiestos conocidos del inventario tecnológico. Añadir un lenguaje exige tocarlas |
| L-81 | 9 | El resolver no instala dependencias que no se pidieron: las reporta como `missing-dependency` y el harness no arranca |
| L-82 | 9 | Las skills se eligen por categoría de tarea y se intercalan por pack; dentro de `skills.maxActive` una skill de lenguaje puede desplazar a una general. No hay ranking por relevancia |
| L-83 | 9 | `hdp plugin audit` señala indicios por texto (procesos, red, entorno, `eval`): son pistas para quien revisa, no un análisis del programa |
| L-84 | 9 | Un plugin solo puede proveer `repository.analyzer`. El modo `decorate` no está implementado y la API 1 no concede permisos a plugins (siempre `[]`) |
| L-85 | 9 | El modelo de permisos de Node limita código JavaScript normal, pero no es una frontera de seguridad frente a código nativo malicioso |
| L-86 | 9 | La capa de repositorio solo existe como políticas (no como configuración), y no hay excepciones de política con vencimiento |
| L-87 | 9 | El pack de Python solo trae analizador. Los *version catalogs* de Gradle no se leen |
| L-88 | 9 | La deriva respecto de `harness.lock` impide iniciar y reanudar runs; `verify`, `tools call` y el resto de comandos no la comprueban |
| L-89 | 9 | La exportación no incluye conexiones, documentos ni aprobaciones (a propósito). La equivalencia tras importar se comprueba con `hdp harness status` en un proceso nuevo |
| L-90 | 9 | La huella de contexto usa el contador aproximado de tokens, no el del proveedor; knowledge y schemas de herramientas cuentan 0 porque se recuperan bajo demanda |
| L-91 | 9 | Los overlays se aplican en orden de nombre de archivo; no hay prioridad declarada entre overlays |
| L-92 | 10 | El SBOM es de código fuente (manifiestos y lockfiles): no describe artefactos construidos, imágenes ni lo desplegado en cada ambiente. Las aristas van solo de cada repositorio a lo que declara; no hay árbol transitivo ni VEX |
| L-93 | 10 | El SBOM no se valida contra el schema oficial de CycloneDX 1.6; las pruebas comprueban la estructura que el código produce |
| L-94 | 10 | El informe de cadena de suministro lee lo que dice el lockfile. No descarga nada: no comprueba que un artefacto coincida con su hash, ni firmas, ni procedencia, ni licencias de transitivas |
| L-95 | 10 | `technology.policy.approvedRegistries` no es un control tipado de las capas: cualquier capa puede cambiar la lista |
| L-96 | 10 | El ciclo de vida de la mayoría de los paquetes es `unknown`: solo se conoce lo que alguien escribió en `.harness/lifecycle.yaml` (o lo mapeado a endoflife.date). `unknown` no se rechaza |
| L-97 | 10 | Las recetas son reemplazos de texto (literal o expresión regular), no transformaciones sobre el árbol sintáctico: pueden tocar un comentario o una cadena. Las revisa una persona y lo que producen se verifica; no están en `harness.lock` ni en la exportación del harness |
| L-98 | 10 | Edición determinista de versiones: npm solo con `package-lock.json` (v2/v3) y cuando las dependencias de la versión nueva son idénticas; pnpm, yarn y Gradle no se editan; en Maven no se toca una versión gestionada por un padre o un BOM ni una propiedad compartida |
| L-99 | 10 | Solo se proponen actualizaciones de dependencias directas. Una transitiva vulnerable se informa (y bloquea si alguien la declara), pero se mueve actualizando el paquete que la trae |
| L-100 | 10 | Una actualización que cruza un major no se propone como destino: se informa como migración disponible. `hdp upgrade plan paquete@version` permite pedirla explícitamente |
| L-101 | 10 | Las cohortes se forman por orden alfabético tras el canario; no se ordenan por el grafo del sistema (proveedores antes que consumidores) ni por criticidad |
| L-102 | 10 | Una excepción acepta advisories del propio paquete en una versión exacta. No cubre advisories de sus dependencias ni un rango de versiones |
| L-103 | 10 | Con `requireSupportedVersions: false`, una versión en fin de vida se admite sin nota en `reasons`; solo la evidencia (`evidence.lifecycle`) lo indica |
| L-104 | 10 | Los comandos de la CLI usan el reloj del sistema; los adaptadores de fuentes en línea (npm, OSV, endoflife.date) siguen sin haberse ejercitado contra los servicios reales (D-10) |
| L-105 | 10 | `hdp upgrade verify` detecta rama movida y destino que dejó de admitirse; no detecta que cambió el perfil de calidad del repositorio ni la receta después de verificar |
| L-106 | 11 | SkillOpt no está integrado. El optimizador propio hace una propuesta por llamada a partir de las experiencias de entrenamiento: no busca, no mantiene una población ni itera sobre validación |
| L-107 | 11 | De `skills.optimization` solo tienen efecto `provider`, `objectives`, `trainingBudget.maxTokens`, `dataset` y `minTokenSaving`. Otras subclaves (`maxCostUsd`, horarios…) se aceptan sin efecto y sin aviso |
| L-108 | 11 | La decisión solo mide correctitud (veredicto del motor), regresiones por política obligatoria y tokens. `objectives` se le dice al optimizador; latencia y coste no se ponderan |
| L-109 | 11 | Sin variantes de una skill por modelo ni por tecnología. La evaluación vale para el proveedor y modelo con que se hizo; si cambian, la promoción se rechaza y hay que evaluar de nuevo |
| L-110 | 11 | La memoria no se inyecta en el contexto de las tareas: se consulta con `hdp memory search`. La búsqueda es léxica |
| L-111 | 11 | Solo se optimizan skills del workspace. Una skill de un pack hay que copiarla antes (`hdp skill add`) |
| L-112 | 11 | El diagnóstico de una experiencia es heurístico (motivo de parada y políticas falladas): no separa lo que se debe a la skill de lo que se debe al modelo o al contexto |
| L-113 | 11 | Muestras pequeñas: con 2 escenarios de holdout el intervalo del 95 % es 0,34–1. Se muestra; no se exige un mínimo estadístico. Cada escenario se repite una vez por variante, lo que con un modelo real no distingue ruido de efecto |
| L-114 | 11 | La experiencia de un run bloqueado es una foto: si el run se reanuda después, no se actualiza. Los tokens de una experiencia son los de toda la tarea |
| L-115 | 11 | Las experiencias de tareas que abarcan varios repositorios (namespace `system:`) y su repetición con commits fijados por repositorio están implementadas, pero no se han ejercitado de extremo a extremo |
| L-116 | 11 | `revalidate` se informa y no se impone: una skill dentro de su rango, en una versión con la que nadie la evaluó, se sigue cargando |
| L-117 | 11 | Una skill `stale` solo vuelve con `hdp skill reinstate`, editándola o promoviendo una versión nueva. No hay reevaluación automática |
| L-118 | 11 | El grafo de dependencias de conocimiento cubre skills y memoria. Snippets, plantillas, packs y recetas no declaran dependencias. Los hechos son tecnologías (del inventario de repositorios legibles) y fuentes de knowledge |
| L-119 | 11 | `hdp knowledge refresh` es manual: no se lanza al entregar un lote de actualización ni al reindexar una fuente |
| L-120 | 11 | Cuando cambia el perfil de calidad aprobado de un repositorio, sus escenarios anteriores ya no se pueden medir (evaluación inconclusa): hacen falta experiencias nuevas |
| L-121 | 11 | Hay dos conjuntos de patrones de credenciales (`extensions.findSecrets` y `redactSecrets` de `learning/experience`) |
| L-122 | 11 | Las tareas y copias de trabajo de las repeticiones quedan en el directorio de estado. **Resuelto en MVP 12** para las copias: `hdp maintenance clean` (ver L-141) |
| L-123 | 11 | Las versiones de tecnología con que se evaluó un candidato se guardan en la evaluación, no en `validation.testedTechnologyVersions` del manifiesto que se instala |
| L-124 | 11 | El permiso de aprendizaje es por repositorio, no por ruta ni por clasificación de los datos. Revocarlo deja de usar las experiencias, no las borra |
| L-125 | 11 | Un texto que ya fue candidato no se vuelve a proponer; si su evaluación quedó inconclusa hay que reevaluar ese candidato (`hdp skill evaluate`) |
| L-126 | 12 | Un experimento repite cada escenario una vez por configuración. Con el proveedor determinista la diferencia de tokens es idéntica en todos los escenarios y el intervalo bootstrap no tiene anchura; con un modelo real, una repetición no separa ruido de efecto |
| L-127 | 12 | Cada repetición recibe el presupuesto de tokens de la tarea original en ambos brazos: un experimento sobre los presupuestos por tier no mide nada |
| L-128 | 12 | El check de un incidente no entra solo al perfil de calidad del repositorio. La tarea de corrección se verifica con el perfil aprobado, que puede no ejecutarlo; quien juzga el fix es `hdp incident verify` |
| L-129 | 12 | Restaurar una copia del estado es manual: con el harness cerrado, reemplazar `hdp.sqlite` y `artifacts/`. `verify-backup` dice cuántos eventos se perderían |
| L-130 | 12 | El journal es append-only por triggers de SQLite y no está firmado ni encadenado: quien es dueño del archivo puede quitar el trigger. La auditoría detecta huecos en la secuencia, credenciales y eventos sin principal; no una reescritura cuidadosa |
| L-131 | 12 | `hdp diagnose` atribuye cada final de run a un componente con reglas sobre lo registrado (motivo de parada, políticas falladas, ediciones rechazadas). No es inferencia causal ni usa un modelo |
| L-132 | 12 | En el perfil de tokens, el contenido por tipo y por skill es la estimación hecha al ensamblar el contexto, no comparable token a token con lo cobrado; no hay desglose por herramienta ni por salida de herramienta |
| L-133 | 12 | La suite de eficiencia son 6 tareas pequeñas de un solo repositorio JavaScript. Con el solucionador de referencia mide al harness, no a un modelo; con el proveedor por defecto nada se resuelve |
| L-134 | 12 | El benchmark de escalabilidad mide una tarea local y el impacto de un contrato con N repositorios. No hay benchmark de tareas que cambien varios repositorios (change sets) |
| L-135 | 12 | El benchmark de tecnología son 10 casos npm sobre fixtures fechados; lo que no cubre está en `notCovered` (typosquatting, documentación de otra versión, runtime sin soporte, release comprometida después de admitida, registry privado, cambios de schema MCP, upgrade mayor y su rollback) |
| L-136 | 12 | Tras promover o revertir, un harness ya abierto se niega a medir, promover o revertir, pero seguiría ejecutando tareas con la configuración con que se abrió. El CLI abre uno por comando; un proceso largo (`hdp mcp serve`) hay que reiniciarlo |
| L-137 | 12 | Un experimento solo cambia `harness.yaml`. Packs, skills, prompts, políticas y código no se pueden medir por este camino |
| L-138 | 12 | Los incidentes se deduplican por el identificador de origen y se importan de uno en uno desde un archivo; no se correlacionan con despliegues, versiones ni telemetría |
| L-139 | 12 | El mantenimiento informa de lo que ve en el estado local. No detecta versiones nuevas de modelos, del Claude CLI, de adaptadores ni del propio HDP, ni propone migraciones del harness |
| L-140 | 12 | Una ablation de un mecanismo que las tareas del workspace no usan termina sin diferencia medible (ocurre con `no-repository-map` en los fixtures): dice que no se observó beneficio aquí, no que el mecanismo sobre |
| L-141 | 12 | Las tareas que un experimento repite y sus copias quedan hasta `hdp maintenance clean`; las tareas en sí (registros, evidencia) no se borran nunca |

## Mejoras y correcciones propuestas

| ID | MVP | Mejora |
|---|---|---|
| M-01 | 1 | Calibrar `fixedOverheadTokens` del adaptador a partir del baseline en lugar de un valor fijo |
| M-02 | 1 | Repetir cada escenario del baseline N veces y reportar variabilidad (los tokens de *thinking* varían) |
| M-03 | 1 | Comando para desbloquear un presupuesto bloqueado por incidente del proveedor |
| M-04 | 1 | Exportación OpenTelemetry de eventos y consumo |
| M-05 | 1 | Sustituir el test de arquitectura propio por dependency-cruiser cuando exista el pack TypeScript |
| M-06 | 2 | Extraer los nombres de los tests fallidos de la salida del runner en lugar de mostrar las últimas líneas |
| M-07 | 2 | Guardar el contenido aprobado de los archivos protegidos (no solo su digest) para poder mostrar el diff exacto |
| M-08 | 3 | Adaptador SCIP o Tree-sitter para consumidores y símbolos entre repositorios, en lugar de inferencia textual |
| M-09 | 3 | Descubrir contratos OpenAPI/Protobuf/AsyncAPI presentes en los repositorios y proponerlos para el manifiesto |
| M-10 | 4 | Excepciones de admisión aprobadas por un usuario, con vencimiento (`hdp deps approve`) |
| M-11 | 4 | Consultas por lotes a OSV (`querybatch`) para escanear inventarios grandes con menos peticiones |
| M-12 | 5 | Medir el recall de la recuperación con un conjunto de tareas con «alcance de oro», no solo un caso por fixture |
| M-13 | 5 | Añadir `findReferences` y tests relacionados al índice (requiere adaptador AST/LSP/SCIP, ver M-08) |
| M-14 | 6 | Protocolo de edición por fragmentos (buscar/reemplazar) para archivos grandes, con el mismo control de alcance |
| M-15 | 6 | Alimentar el router de modelos con resultados medidos por tier y categoría (llega con MVP 12) |
| M-16 | 6 | Ejecutar `claude-code-agent` con `stream-json` para registrar cada turno y cortar al superar un umbral, en vez de conocer el uso solo al final |
| M-17 | 6 | Aviso en el handoff cuando el parche toca archivos que ningún criterio de aceptación ni hallazgo justifica (L-46) |
| M-18 | 7 | Modo contenedor para Code Mode y para herramientas CLI, reutilizando el sandbox de contenedor del MVP 2 |
| M-19 | 7 | Bucle de herramientas para el agente de protocolo del runtime (pedir una tool, recibir la vista compacta, seguir) |
| M-20 | 7 | Importador que proponga un manifiesto a partir de `--help` de una CLI o de un documento OpenAPI, para revisión |
| M-21 | 7 | Declarar en cada adaptador de modelo si es local o externo, y usarlo para las fuentes de knowledge en vez de asumirlo |
| M-22 | 8 | Adaptador de GitHub (`gh` o GitHub App) detrás del puerto `ChangeHost`, con búsqueda del PR por clave de idempotencia (D-16) |
| M-23 | 8 | Rebase asistido: volver a aplicar el parche sobre la base nueva y reverificar solo el alcance afectado (L-70) |
| M-24 | 8 | Ejecutar en paralelo los nodos independientes del DAG, cada uno en su workspace aislado (L-64) |
| M-25 | 8 | Repartir el presupuesto entre pasos según la complejidad de cada nodo, con reserva para integración y reparación (L-76) |
| M-26 | 8 | Adaptador de entorno con Docker Compose para servicios reales, con health checks y limpieza (D-18) |
| M-27 | 8 | Adaptador de oasdiff y de Buf como herramientas aprobadas, manteniendo el comparador propio como respaldo (D-19) |
| M-28 | 9 | Adaptadores de registry y advisories para la JVM (Maven Central, OSV) detrás de los puertos de Technology Intelligence (D-25) |
| M-29 | 9 | Llevar a los packs las extensiones escaneadas por el grafo y los manifiestos del inventario (L-80) |
| M-30 | 9 | Admisión de dependencias antes de un build de Maven/Gradle: modo offline y espejo aprobado (L-78) |
| M-31 | 9 | Abrir más puntos a plugins (detectores de perfil, herramientas) y el modo `decorate`, con permisos declarados y concedidos (L-84) |
| M-32 | 9 | `pack install` desde un origen remoto con verificación de firma (D-23) |
| M-33 | 9 | Ranking de skills por relevancia para la tarea, no solo por categoría (L-82) |
| M-34 | 9 | Comprobar la deriva del lock también en `verify` y en las llamadas a herramientas (L-88) |
| M-35 | 9 | Perfil de organización desde una ubicación administrada y verificable, no una variable de entorno (D-24) |
| M-36 | 10 | Entregar un lote como rama y PR por repositorio mediante el `ChangeHost`, reutilizando la saga de change sets (D-31, D-16) |
| M-37 | 10 | Regenerar lockfiles con el gestor de paquetes en sandbox, con registry aprobado y sin scripts de instalación (D-29, L-98) |
| M-38 | 10 | Ordenar las cohortes con el grafo del sistema y la criticidad de cada componente (L-101) |
| M-39 | 10 | Validar el SBOM contra el schema oficial y añadir VEX con las excepciones vigentes (L-92, L-93) |
| M-40 | 10 | Incluir recetas en `harness.lock` y en la exportación del harness; recetas sobre el árbol sintáctico mediante un adaptador (L-97, D-26) |
| M-41 | 10 | Hacer de `approvedRegistries` un control tipado (`subset`) de las capas (L-95) |
| M-42 | 10 | Avisar con antelación de excepciones y líneas de soporte próximas a vencer (`hdp lifecycle report --within 30d`) |
| M-43 | 10 | Invalidar la evidencia de un lote cuando cambian el perfil de calidad o la receta (L-105) |
| M-44 | 11 | Adaptador de SkillOpt detrás del puerto `SkillOptimizer`, ejecutado fuera de línea y con el mismo guardián de propuestas (D-32) |
| M-45 | 11 | Inyectar en el bundle de contexto la memoria verificada relevante para la tarea, con presupuesto propio (L-110) |
| M-46 | 11 | Repetir cada escenario N veces por variante y exigir un mínimo de escenarios según el riesgo de la skill (L-113, D-35) |
| M-47 | 11 | Variantes de una skill por modelo y por versión de tecnología, elegidas por el router (L-109) |
| M-48 | 11 | Lanzar `knowledge refresh` al entregar un lote y al reindexar, y reevaluar automáticamente las skills marcadas `revalidate` dentro del presupuesto del pipeline (L-116, L-119) |
| M-49 | 11 | Un solo conjunto de patrones de credenciales para extensiones, memoria y experiencias (L-121) |
| M-50 | 11 | Limpieza de tareas y copias de trabajo de repeticiones antiguas (L-122). **Hecho en MVP 12**: `hdp maintenance report` y `hdp maintenance clean` |
| M-51 | 11 | Avisar de las subclaves de `skills.optimization` que no tienen efecto (L-107) |
| M-52 | 11 | Escribir en el manifiesto promovido las versiones de tecnología con que se evaluó (L-123) |
| M-53 | 12 | Repetir cada escenario N veces por configuración y exigir un mínimo según el riesgo del cambio; prueba pareada sobre las repeticiones (L-126, D-39) |
| M-54 | 12 | Experimentos sobre presupuestos por tier: que cada brazo reciba el presupuesto de su propia configuración (L-127) |
| M-55 | 12 | Proponer el check de un incidente como entrada del perfil de calidad, para que una persona lo apruebe y la tarea se verifique con él (L-128) |
| M-56 | 12 | `hdp maintenance restore`, con verificación previa y copia del estado que se reemplaza (L-129, D-42) |
| M-57 | 12 | Encadenar el journal por hash y firmar el último eslabón, para que una reescritura sea detectable (L-130, D-40) |
| M-58 | 12 | Recargar la configuración en procesos largos cuando `harness.yaml` cambia, o negarse a iniciar tareas hasta reiniciar (L-136) |
| M-59 | 12 | Desglose de tokens por herramienta y contenido medido con el contador del proveedor (L-132) |
| M-60 | 12 | Ampliar la suite de eficiencia (más tareas, otros lenguajes, tareas multi-repositorio) y publicar sus resultados con un modelo real (L-133, L-134, D-37, D-38) |
| M-61 | 12 | Importar incidentes desde una plataforma y correlacionarlos con versiones desplegadas (D-36, L-138) |
| M-62 | 12 | Aviso de versiones nuevas del runtime, del Claude CLI y de los modelos configurados, con el experimento que habría que repetir (L-139) |
