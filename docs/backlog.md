# Backlog: decisiones, límites y mejoras

Registro acumulado durante la implementación. Cada entrada indica el MVP donde apareció.
`D-` son decisiones, `L-` límites conocidos de lo implementado y `M-` mejoras o correcciones.

El 2026-12-02 el responsable del proyecto delegó las decisiones pendientes y las mejoras
propuestas. Las tablas dicen qué se decidió, por qué y en qué estado quedó cada una. Las
decisiones estructurales están además en `docs/adr/` (018 a 020, y las ampliaciones de 015 y
016). El mismo día precisó que HDP se usa con los CLI de suscripción y no con API por clave
(D-02, D-44), y describió el uso previsto: seguir usando `claude` o `codex` con HDP integrado
(D-45, D-46, ADR-021).

## Lo que solo puede hacer el responsable

Nada de esto bloquea el uso de HDP. Son acciones que requieren credenciales, instalar
software, gastar la suscripción de Claude o publicar, y por eso no se hicieron.

| Acción | Para qué | Decisiones |
|---|---|---|
| Instalar otro CLI con suscripción si se quiere usar con HDP | Hay adaptadores para los CLI instalados y probados de verdad en esta máquina: `claude`, `codex`, `opencode` y `agy` (Gemini). Otro CLI necesita medir su salida real y escribir su adaptador | D-44 |
| Ejecutar `hdp integrate claude-code` o `hdp integrate codex` en cada proyecto donde se quiera | Deja que ese agente use HDP ahí. Es una decisión de la persona; un agente no puede tomarla | D-45 |
| Con Codex, confiar en el proyecto la primera vez (abrir `codex` ahí y aceptar) | Codex ignora la configuración de un proyecto en el que la persona no ha confiado. HDP no toca la configuración personal de Codex | D-45 |
| Instalar un JDK y Maven | Verificar de verdad el pack de Java; hoy sus comandos se prueban contra un doble | D-21 |
| Encender Docker y tener una imagen local con el toolchain | Ejecutar las 3 pruebas omitidas del sandbox de contenedor. En macOS ya no hace falta para estar aislado | D-06 |
| Autorizar un gasto de suscripción para medir a escala | Ejecutar el benchmark de eficiencia y un experimento con repeticiones (3 o más por escenario). Una sola tarea T2 con Codex gasta unos 176.000 tokens brutos | D-37, D-34 |
| Decidir licencia y nombre público si algún día se distribuye | Hoy es un paquete privado sin licencia concedida | D-01 |
| Publicar el repositorio si se quiere | Todo el trabajo está en `main`; no hay remoto y nada se publicó | D-05 |
| Probar en Linux | Solo se ha ejecutado en macOS | D-03 |

## Decisiones tomadas

Estado: **Implementado** (hay código y pruebas), **Registrado** (se mantiene el equivalente
local como camino soportado; se indica cuándo convendría cambiarlo) o **Del responsable**
(ver la tabla anterior).

| ID | MVP | Decisión | Qué se decidió y por qué | Estado |
|---|---|---|---|---|
| D-01 | 1 | Licencia, nombre público y distribución | Paquete privado (`private: true`, `license: UNLICENSED`), nombre `hdp`. No se concede ninguna licencia hasta que el responsable elija una: es la única opción que no lo compromete | Del responsable |
| D-02 | 1 | Proveedor de inferencia real | **Los CLI con suscripción son el camino de HDP, no las API con clave** (decisión del responsable, 2026-12-02). Proveedores reales: `claude-code`, `claude-code-agent`, `codex` y `codex-agent`. Un CLI decide por dentro cuántas llamadas hace, así que solo corre `monitored`: no hay proveedor `strict` con modelo real y no se busca. El proveedor `anthropic-api`, añadido el mismo día, se retiró (está en el historial de git, commit `0f0a0bd`) | Implementado |
| D-03 | 1 | Plataformas soportadas | macOS es la plataforma soportada y probada. En Linux no hay sandbox del sistema operativo (`auto` cae a contenedor o a proceso) y no se ha ejecutado; Windows no se soporta. `hdp doctor` dice qué plataforma y qué aislamiento encontró | Implementado (macOS) |
| D-04 | 1 | Presupuestos por tier y cuotas | Los valores de la especificación (§13.3) dimensionan el trabajo y no se cambian. Encima se permite lo que el proveedor de las tareas relee en cada llamada (D-11). Un experimento que cambia `tasks.tiers` da a cada brazo el presupuesto de su propia configuración (M-54) | Implementado |
| D-05 | 2 | Commits y ramas | Un commit por incremento, después de pasar la suite completa, directamente en `main` (pedido por el responsable el 2026-12-02; la rama `v9-mvp-2-12` se fusionó por fast-forward). Sin push: no hay remoto | Implementado |
| D-06 | 2 | Aislamiento para ejecutar checks | `execution.sandbox.mode: auto` por defecto: contenedor si hay una imagen configurada y disponible; si no, el sandbox del sistema operativo (macOS: sin red, escritura solo en la copia, el directorio del usuario oculto); si no, proceso. El modo proceso no es una frontera y la auditoría lo declara «no verificable». HDP nunca descarga imágenes | Implementado |
| D-07 | 2 | Quién aprueba una entrega | Separación de funciones configurable: `governance.separationOfDuties.decisions` puede incluir `delivery` (desde el riesgo `deliveryFromRisk`), `change-set`, `skill-promotion` y `harness-promotion`. Con ella, quien creó la tarea o lanzó el run no lo aprueba. Apagada por defecto: en una máquina de una sola persona bloquearía todo. La identidad es la cuenta del sistema operativo: se afirma, no se autentica (ADR-020) | Implementado |
| D-08 | 3 | Repositorios remotos: credenciales y hosts | No se añade manejo de credenciales. El clon usa el git del usuario sin pedir nada (`GIT_TERMINAL_PROMPT=0`): lo que su git puede clonar sin preguntar, HDP lo materializa. Cambiarlo cuando haya un host real que integrar (D-16) | Registrado |
| D-09 | 4 | Context7 u otro índice de documentación | No se integra: enviaría a un tercero qué paquetes y versiones usa cada repositorio. La documentación sale del paquete instalado (tipos y README de la versión exacta), que es más fiel a la versión en uso. El puerto `DocumentationSource` queda para un índice interno | Registrado |
| D-10 | 4 | Modo `online` de Technology Intelligence | `offline` sigue siendo el valor por defecto; `online` lo activa cada workspace a sabiendas. La lista de registries aprobados solo se puede estrechar al bajar de capa (M-41). Los nombres de `privateScopes` nunca salen. No se añadieron pruebas en vivo a la suite: la haría depender de la red | Implementado |
| D-11 | 6 | Presupuesto del agente real | Dos cosas. **Corte**: HDP detiene al agente donde termina el presupuesto; con Claude lee cada turno, con Codex (que solo informa al final) estima las llamadas por los pasos que ve. **Tamaño**: cada llamada de un CLI relee sus propias instrucciones (Claude ≈ 3.850 tokens, Codex ≈ 18.300) y el contexto que HDP le dio; el presupuesto de una tarea permite eso por cada llamada del tier, encima de lo del trabajo (§13.1: n llamadas cuestan n veces el contexto inicial). T2 queda en 93.800 tokens con `claude-code-agent` y 209.400 con `codex-agent`. Medido el 2026-12-02 en la misma corrección T2: Claude terminó y verificó con 22.297 tokens; Codex, con 175.868 (91 % relectura de caché) | Implementado |
| D-12 | 6 | ¿`hdp apply` crea rama y commit? | No. Deja el cambio sin confirmar en el árbol de trabajo: el commit es el acto con el que una persona se hace responsable del cambio, y sus hooks y su firma son suyos | Registrado |
| D-13 | 7 | Aislamiento de Code Mode y herramientas CLI | Los programas de Code Mode corren además confinados por el sandbox del sistema operativo de D-06. Las herramientas CLI siguen siendo procesos del host con entorno mínimo: las registra una persona con su manifiesto y a menudo necesitan red o archivos que un sandbox genérico les negaría; cada llamada pasa por el gateway de herramientas | Implementado (Code Mode) |
| D-14 | 7 | Almacén de secretos | Solo referencias `env://NOMBRE`, resueltas al llamar. Un llavero o Vault se añade cuando exista un despliegue compartido; para una máquina de desarrollo, el entorno basta y no guarda nada en el estado | Registrado |
| D-15 | 7 | Conectar el servidor MCP de HDP al agente real | No se conectó: hay que comprobarlo contra el CLI real en varias ejecuciones y cada una gasta suscripción. El servidor está probado con el cliente propio. Hacerlo junto con D-37 | Registrado |
| D-16 | 8 | Host de código real (GitHub/GitLab) | No se integra: publicar ramas y PR necesita credenciales y es publicar, cosa que la especificación (§0) prohíbe sin autorización. El host local (ramas en el repositorio local y PR como registros) es el camino soportado; el puerto `ChangeHost` queda listo | Registrado |
| D-17 | 8 | Quién aprueba un change set | Una aprobación para toda la composición verificada, y con `separationOfDuties` de alguien distinto de quien lo creó. No hay aprobación por dueño de repositorio: no existe resolución de dueños (L-30) | Implementado |
| D-18 | 8 | Entorno de integración con servicios reales | Se mantiene la composición de árboles de archivos con checks en el sandbox. Levantar servicios exige imágenes, que HDP no descarga | Registrado |
| D-19 | 8 | Verificadores de contratos externos | Comparador propio de OpenAPI. Un contrato de otro tipo que cambia bloquea con `error` (compatibilidad desconocida), que es el lado seguro. Integrar oasdiff o Buf cuando haya contratos que el comparador clasifique `unknown` con frecuencia | Registrado |
| D-20 | 8 | Identidad y firma de los commits de HDP | `coordination.commitAuthor` o la identidad de git, sin firma: HDP no maneja claves de firma de nadie | Registrado |
| D-21 | 9 | JDK y Maven | Instalar software en la máquina es del responsable | Del responsable |
| D-22 | 9 | Aislamiento de plugins ejecutables | Se ejecutan confinados por el sandbox disponible (contenedor o sistema operativo). Sin ninguno se rechazan, salvo `hdp plugin enable --trusted`, que queda registrado como `trusted-process` | Implementado |
| D-23 | 9 | Distribución de packs y plugins de terceros | Solo packs incorporados y directorios copiados a mano, con integridad por digest en `harness.lock`. Un registry con firmas se justifica cuando haya terceros que publiquen | Registrado |
| D-24 | 9 | Dónde vive el perfil de organización | Variables de entorno (`HDP_ORGANIZATION_PROFILE`…): quien controla el entorno del proceso controla esa capa. Suficiente mientras HDP corra en la máquina de quien lo usa | Registrado |
| D-25 | 9 | Registry y advisories para la JVM | No hay adaptador; el inventario Maven/Gradle es local. Va después de D-21: sin JDK no se puede verificar | Registrado |
| D-26 | 10 | Renovate y OpenRewrite | Se mantienen el planificador propio y las recetas de texto, cuyo resultado se verifica. OpenRewrite necesita una JVM (D-21) | Registrado |
| D-27 | 10 | endoflife.date | El adaptador existe y solo pregunta por los productos mapeados en configuración; no se ha contactado. Se usa en modo `online` (D-10) | Registrado |
| D-28 | 10 | Procedencia y firmas | No se verifican y el informe lo declara en `notVerified`: decir «verificado» sin descargar ni comprobar sería falso | Registrado |
| D-29 | 10 | Gestor de paquetes con red para regenerar lockfiles | No: abre la red dentro del sandbox. HDP edita solo cuando el resultado es determinista; en otro caso el repositorio queda `failed` con la acción sugerida | Registrado |
| D-30 | 10 | Excepciones de seguridad | Las aprueba una persona, por un máximo de 30 días que ninguna capa inferior puede ampliar. Una segunda persona no se implementó: exige un flujo de solicitud y aprobación que hoy no existe | Registrado |
| D-31 | 10 | Entrega de un lote | Cambios sin confirmar en cada árbol de trabajo, igual que D-12 | Registrado |
| D-32 | 11 | SkillOpt | No se integra (entorno Python, contrato y licencia sin validar). Optimizador reflexivo propio detrás del puerto `SkillOptimizer` | Registrado |
| D-33 | 11 | Quién promueve una skill | Con `separationOfDuties: [skill-promotion]`, alguien distinto de quien mandó escribir el candidato y de quien lo evaluó. El alcance máximo de lo aprendido sigue siendo el sistema | Implementado |
| D-34 | 11 | Con qué proveedor se optimiza | El optimizador no envía experiencias a un modelo fuera de la máquina salvo que el workspace ponga `skills.optimization.allowExternalModel: true`. Cada proveedor declara si corre aquí o fuera | Implementado |
| D-35 | 11 | Umbrales de promoción de skills | Se mantienen (`minHoldout` 2, ahorro mínimo 10 %). Nuevo: `skills.optimization.repetitions`; con un proveedor no determinista, menos de 3 repeticiones dejan inconclusa una comparación favorable | Implementado |
| D-36 | 12 | Adaptadores de incidentes y telemetría | Importación desde un archivo `IncidentReport`. Una plataforma real necesita credenciales y decidir qué datos de producción entran | Registrado |
| D-37 | 12 | Experimentos y benchmarks con un modelo real | No se ejecutaron: con repeticiones gastan mucho más que una tarea. Solo las dos ejecuciones acotadas de D-11. El mecanismo está listo (repeticiones, regla de ruido, presupuesto por brazo) | Del responsable |
| D-38 | 12 | Benchmark de 300 tareas | Se acota a la suite semilla de 6 tareas. Construir 300 tareas con solución de referencia es un proyecto en sí; ampliarla es M-60 | Registrado |
| D-39 | 12 | Umbrales de un experimento y quién promueve | Umbrales sin cambio; `metaHarness.experiments.repetitions` y la misma regla de ruido que D-35. Con `separationOfDuties: [harness-promotion]`, promueve alguien distinto de quien escribió y midió el candidato | Implementado |
| D-40 | 12 | Qué exige la certificación | Los 15 controles deben pasar. En macOS una instalación por defecto certifica tras `hdp harness build` y `hdp maintenance backup` (o un ancla del journal guardada fuera). El journal es una cadena de hashes. Con un proveedor `monitored` consentido no certifica: su consumo se conoce después, no se limita antes | Implementado |
| D-41 | 12 | Optimizadores de configuración o prompts (DSPy, GEPA, ACE) | No se integran: un candidato lo escribe una persona o es una ablation con nombre. Cualquiera que se añada pasa por la misma evaluación | Registrado |
| D-42 | 12 | Copias del estado | `hdp maintenance backup` y `hdp maintenance restore` (verifica la copia y guarda lo que reemplaza). Frecuencia y destino son de quien opera: HDP no programa tareas | Implementado |
| D-43 | 12 | Declarar la v9.0 implementada | No se declara completa. Sí se declara: los 12 MVP con su Definition of Done como pruebas, un proveedor estricto, aislamiento real en macOS e instalación certificable. Falta validarla con un modelo real a escala (D-37). Ver `docs/audit-v9.0.md` | Registrado |
| D-44 | – | Para qué proveedores se construye | Para los CLI que el responsable usa con su suscripción. Solo se escribe un adaptador para un CLI instalado que se pueda ejercitar de verdad: hoy `claude` (2.1.334) y `codex` (0.172.0). `agents.runs` nombra el que ejecuta las tareas; `agents.default`, el de las inferencias sueltas | Implementado |
| D-45 | – | Cómo se usa HDP desde el agente que ya se usa | Como servidor MCP de **sesión** (`hdp mcp serve --session`) con seis herramientas: abrir una tarea, pedir su contexto, verificar, delegar la tarea entera, admitir una dependencia y resolver documentación. Corre con la autoridad de la persona que lo activó y lo acota la superficie: no aprueba, no aplica, no concede acceso ni amplía presupuestos, y el agente no dimensiona su propia tarea. `hdp integrate claude-code\|codex [--remove]` escribe los archivos del proyecto. Verificado contra Claude Code y Codex reales (ADR-021) | Implementado |
| D-46 | – | Si el agente pregunta antes de cada herramienta de HDP | Por defecto no: integrar ya es la decisión, y ninguna herramienta de la sesión cambia los archivos de la persona ni decide por ella. `hdp integrate <agente> --ask` deja que el agente pregunte cada vez | Implementado |

## Límites conocidos

| ID | MVP | Límite |
|---|---|---|
| L-01 | 1 | El Claude CLI solo puede correr en modo `monitored`: HDP admite la invocación, no cada turno interno. **Acotado**: sigue siendo `monitored`, pero el agente se ejecuta con `stream-json`, cada turno se contabiliza y se detiene donde termina el presupuesto (D-11) |
| L-02 | 1 | La suite no llama al Claude real; usa resultados capturados del CLI 2.1.333. Hay que repetir el spike al actualizar el CLI. Dos ejecuciones reales acotadas el 2026-12-02 con el CLI 2.1.334 (D-11) |
| L-03 | 1 | La estimación de entrada para `claude-code` es heurística (caracteres/3 + 700 fijos) |
| L-04 | 1 | El tope de salida incluye *thinking*; un tope ajustado puede truncar el turno y provocar reintentos |
| L-05 | 1 | Sin grafo de sistema, los consumidores fuera del alcance declarado son desconocidos |
| L-06 | 1 | La clasificación de categoría es por palabras clave (español e inglés) |
| L-07 | 1 | Dos clones locales del mismo repositorio, sin manifiesto, comparten estado; los forks sin remoto comparten identidad |
| L-08 | 1 | El arranque del CLI depende del caché de compilación de Node (0,8 s en frío, 0,3 s después) |
| L-09 | 1 | El journal de eventos no tiene retención ni paginación (`hdp audit` devuelve hasta 1.000) |
| L-10 | 1 | Los grants no se pueden revocar desde el CLI (el modelo sí lo contempla). **Resuelto**: `hdp grant list`, `hdp grant revoke` y `hdp repo revoke` |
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
| L-33 | 4 | Los wrappers de la guardia de instalación (modo `process`) se pueden esquivar con una ruta absoluta. El control real es el check `TECH-DEPS` de `hdp verify` y el modo `container`, que no tiene red. El sandbox del sistema operativo (por defecto en macOS) tampoco tiene red |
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
| L-45 | 6 | Un agente externo en modo `monitored` no tiene techo de tokens: HDP admite la invocación, no cada turno. En la ejecución real una corrección de una línea usó 6 turnos y 24.549 tokens (reservados: 7.235). **Resuelto**: el agente se detiene por turnos al llegar al techo de la llamada; en la ejecución real con 15.000 autorizados paró en 12.901. El turno en curso puede pasarse del techo de la llamada (151 tokens en esa ejecución); la reserva de finalización (15 %) absorbe ese exceso salvo que un solo turno sea enorme |
| L-46 | 6 | El alcance se impone por rutas, no por necesidad: el agente real añadió una validación no pedida en otro archivo permitido. El parche lo muestra, pero nada lo rechaza |
| L-47 | 6 | Con `claude-code-agent` los cambios fuera de alcance se revierten después de que el agente termina (comparando el árbol), no se impiden mientras edita. Trabaja sobre la copia aislada, nunca sobre el árbol del usuario |
| L-48 | 6 | Los pasos de un plan se ejecutan en serie y en el orden de sus dependencias; no hay ejecución paralela ni replanificación a mitad de run |
| L-49 | 6 | Un run interrumpido repite el intento en curso desde el último estado guardado: la inferencia que estaba en vuelo queda `uncertain` y se vuelve a pedir |
| L-50 | 6 | Un solo agente por run. No hay revisor ni especialistas; la especificación los deja como opción P2 «según evidencia» |
| L-51 | 6 | El protocolo de edición por archivo completo (`=== FILE … ===`) no sirve para archivos grandes; el tope de salida por defecto es 4.000 tokens |
| L-52 | 6 | La copia aislada parte del commit de referencia: el trabajo sin confirmar del usuario no entra, y `hdp apply` falla si el árbol cambió de forma incompatible |
| L-53 | 6 | La firma de un fallo se obtiene de las líneas que nombran fallos en la salida del check (formato de `node:test`, TAP y similares); con otros formatos dos fallos distintos pueden parecer el mismo |
| L-54 | 7 | Code Mode se aísla con un proceso Node bajo `--permission` (sin sistema de archivos, red, procesos hijos ni workers), sin entorno y sin generación de código desde cadenas. Node documenta que su modelo de permisos no es una frontera frente a código malicioso: es defensa en profundidad. El programa nunca tiene credenciales; cada llamada la autoriza el proceso padre. No hay modo contenedor (necesita una imagen local con Node). **Acotado**: en macOS el programa corre además confinado por el sandbox del sistema operativo (D-13) |
| L-55 | 7 | Una herramienta CLI se ejecuta como proceso del host con `PATH` y las variables declaradas; no se le restringe el sistema de archivos ni la red. `sideEffects: none` en un manifiesto es una declaración, no una garantía |
| L-56 | 7 | MCP: solo transporte stdio; sin HTTP, resources, prompts ni sampling. Las peticiones del servidor al cliente se rechazan. Los efectos de una tool MCP son `external` salvo que el usuario declare otra cosa en el manifiesto |
| L-57 | 7 | OpenAPI: cuerpos JSON, autenticación `bearer` o ninguna, referencias locales `$ref`. No hay adaptadores GraphQL, gRPC, bases de datos ni webhooks |
| L-58 | 7 | La validación JSON Schema cubre un subconjunto. Una tool cuyo schema usa algo fuera de él (`if/then`, `$ref`, `patternProperties`, `not`…) se registra pero no se puede llamar, y se indica por qué |
| L-59 | 7 | El descubrimiento de herramientas y la búsqueda en documentos son léxicos (coincidencia de términos), no semánticos |
| L-60 | 7 | Knowledge: Markdown, texto, JSON y YAML; PDF no. Para un agente se asume que el destino es un modelo externo; los adaptadores de modelo no declaran todavía si son locales. **Resuelto**: en parte: cada adaptador de modelo declara si corre aquí o fuera (`location`) |
| L-61 | 7 | El agente de protocolo del runtime (MVP 6) no usa herramientas durante un run. Las herramientas llegan a un agente por el servidor MCP de HDP o por la API de casos de uso |
| L-62 | 7 | La reconciliación automática necesita que el usuario declare una operación de consulta que reciba la clave de idempotencia. Sin ella, y si la operación no es idempotente, la decide una persona (`hdp journal resolve`). Una operación `intended` cuyo proceso murió se trata como dudosa |
| L-63 | 7 | En Code Mode cada llamada se identifica por programa y posición. Un programa cuyo orden de llamadas no es determinista puede no reconocer, al repetirse, lo que ya hizo |
| L-64 | 8 | Los pasos de un run se ejecutan de uno en uno. El scheduler admite concurrencia y se usa con ella en la verificación de sistema; ejecutar agentes en paralelo en workspaces aislados no está implementado |
| L-65 | 8 | Con un agente que edita en sitio (`claude-code-agent`), un archivo ya cambiado por un paso anterior se juzga con el alcance de la tarea: un paso posterior podría volver a tocarlo sin que se detecte. Con el agente de protocolo el alcance por paso es exacto |
| L-66 | 8 | El comparador de OpenAPI cubre un subconjunto: operaciones, parámetros, cuerpos y respuestas JSON, tipos, enums y `$ref` locales. Combinadores (`oneOf`/`anyOf`/`allOf`), referencias externas y cambios de seguridad se clasifican `unknown` |
| L-67 | 8 | El uso que un consumidor hace de un contrato se detecta léxicamente (rutas escritas como cadena o plantilla). Rutas concatenadas, clientes generados o SDK no se detectan y la celda queda `unknown`. El método HTTP no se establece |
| L-68 | 8 | Solo se comparan contratos OpenAPI. Protobuf, eventos, GraphQL, paquetes y base de datos no tienen verificador |
| L-69 | 8 | El entorno de integración es una composición de árboles de archivos: no hay servicios, base de datos, bus, health checks ni relojes controlados. Corre en el sandbox configurado, que por defecto no es una frontera de seguridad (D-06). En macOS el sandbox por defecto sí es una frontera (D-06) |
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
| L-88 | 9 | La deriva respecto de `harness.lock` impide iniciar y reanudar runs; `verify`, `tools call` y el resto de comandos no la comprueban. **Resuelto**: `verify` y las llamadas a herramientas también rechazan un harness que se desvió de su lockfile |
| L-89 | 9 | La exportación no incluye conexiones, documentos ni aprobaciones (a propósito). La equivalencia tras importar se comprueba con `hdp harness status` en un proceso nuevo |
| L-90 | 9 | La huella de contexto usa el contador aproximado de tokens, no el del proveedor; knowledge y schemas de herramientas cuentan 0 porque se recuperan bajo demanda |
| L-91 | 9 | Los overlays se aplican en orden de nombre de archivo; no hay prioridad declarada entre overlays |
| L-92 | 10 | El SBOM es de código fuente (manifiestos y lockfiles): no describe artefactos construidos, imágenes ni lo desplegado en cada ambiente. Las aristas van solo de cada repositorio a lo que declara; no hay árbol transitivo ni VEX |
| L-93 | 10 | El SBOM no se valida contra el schema oficial de CycloneDX 1.6; las pruebas comprueban la estructura que el código produce |
| L-94 | 10 | El informe de cadena de suministro lee lo que dice el lockfile. No descarga nada: no comprueba que un artefacto coincida con su hash, ni firmas, ni procedencia, ni licencias de transitivas |
| L-95 | 10 | `technology.policy.approvedRegistries` no es un control tipado de las capas: cualquier capa puede cambiar la lista. **Resuelto**: es un control `allowlist` de las capas: una vez fijada, una capa inferior solo puede quitar registries |
| L-96 | 10 | El ciclo de vida de la mayoría de los paquetes es `unknown`: solo se conoce lo que alguien escribió en `.harness/lifecycle.yaml` (o lo mapeado a endoflife.date). `unknown` no se rechaza |
| L-97 | 10 | Las recetas son reemplazos de texto (literal o expresión regular), no transformaciones sobre el árbol sintáctico: pueden tocar un comentario o una cadena. Las revisa una persona y lo que producen se verifica; no están en `harness.lock` ni en la exportación del harness |
| L-98 | 10 | Edición determinista de versiones: npm solo con `package-lock.json` (v2/v3) y cuando las dependencias de la versión nueva son idénticas; pnpm, yarn y Gradle no se editan; en Maven no se toca una versión gestionada por un padre o un BOM ni una propiedad compartida |
| L-99 | 10 | Solo se proponen actualizaciones de dependencias directas. Una transitiva vulnerable se informa (y bloquea si alguien la declara), pero se mueve actualizando el paquete que la trae |
| L-100 | 10 | Una actualización que cruza un major no se propone como destino: se informa como migración disponible. `hdp upgrade plan paquete@version` permite pedirla explícitamente |
| L-101 | 10 | Las cohortes se forman por orden alfabético tras el canario; no se ordenan por el grafo del sistema (proveedores antes que consumidores) ni por criticidad |
| L-102 | 10 | Una excepción acepta advisories del propio paquete en una versión exacta. No cubre advisories de sus dependencias ni un rango de versiones |
| L-103 | 10 | Con `requireSupportedVersions: false`, una versión en fin de vida se admite sin nota en `reasons`; solo la evidencia (`evidence.lifecycle`) lo indica |
| L-104 | 10 | Los comandos de la CLI usan el reloj del sistema; los adaptadores de fuentes en línea (npm, OSV, endoflife.date) siguen sin haberse ejercitado contra los servicios reales (D-10). Sigue igual: no se añadieron pruebas en vivo (D-10) |
| L-105 | 10 | `hdp upgrade verify` detecta rama movida y destino que dejó de admitirse; no detecta que cambió el perfil de calidad del repositorio ni la receta después de verificar. **Resuelto**: la evidencia de un lote deja de valer si cambió el perfil de calidad aprobado o la receta |
| L-106 | 11 | SkillOpt no está integrado. El optimizador propio hace una propuesta por llamada a partir de las experiencias de entrenamiento: no busca, no mantiene una población ni itera sobre validación |
| L-107 | 11 | De `skills.optimization` solo tienen efecto `provider`, `objectives`, `trainingBudget.maxTokens`, `dataset` y `minTokenSaving`. Otras subclaves (`maxCostUsd`, horarios…) se aceptan sin efecto y sin aviso. **Resuelto**: las subclaves sin efecto se reportan como no implementadas |
| L-108 | 11 | La decisión solo mide correctitud (veredicto del motor), regresiones por política obligatoria y tokens. `objectives` se le dice al optimizador; latencia y coste no se ponderan |
| L-109 | 11 | Sin variantes de una skill por modelo ni por tecnología. La evaluación vale para el proveedor y modelo con que se hizo; si cambian, la promoción se rechaza y hay que evaluar de nuevo |
| L-110 | 11 | La memoria no se inyecta en el contexto de las tareas: se consulta con `hdp memory search`. La búsqueda es léxica. **Resuelto**: la memoria verificada y pertinente entra al contexto de la tarea con presupuesto propio (`context.memory`), marcada como recuerdo y no como regla. La búsqueda sigue siendo léxica |
| L-111 | 11 | Solo se optimizan skills del workspace. Una skill de un pack hay que copiarla antes (`hdp skill add`) |
| L-112 | 11 | El diagnóstico de una experiencia es heurístico (motivo de parada y políticas falladas): no separa lo que se debe a la skill de lo que se debe al modelo o al contexto |
| L-113 | 11 | Muestras pequeñas: con 2 escenarios de holdout el intervalo del 95 % es 0,34–1. Se muestra; no se exige un mínimo estadístico. Cada escenario se repite una vez por variante, lo que con un modelo real no distingue ruido de efecto. **Resuelto**: `skills.optimization.repetitions`; con un proveedor no determinista, menos de 3 repeticiones dejan inconclusa una comparación favorable |
| L-114 | 11 | La experiencia de un run bloqueado es una foto: si el run se reanuda después, no se actualiza. Los tokens de una experiencia son los de toda la tarea |
| L-115 | 11 | Las experiencias de tareas que abarcan varios repositorios (namespace `system:`) y su repetición con commits fijados por repositorio están implementadas, pero no se han ejercitado de extremo a extremo |
| L-116 | 11 | `revalidate` se informa y no se impone: una skill dentro de su rango, en una versión con la que nadie la evaluó, se sigue cargando |
| L-117 | 11 | Una skill `stale` solo vuelve con `hdp skill reinstate`, editándola o promoviendo una versión nueva. No hay reevaluación automática |
| L-118 | 11 | El grafo de dependencias de conocimiento cubre skills y memoria. Snippets, plantillas, packs y recetas no declaran dependencias. Los hechos son tecnologías (del inventario de repositorios legibles) y fuentes de knowledge |
| L-119 | 11 | `hdp knowledge refresh` es manual: no se lanza al entregar un lote de actualización ni al reindexar una fuente |
| L-120 | 11 | Cuando cambia el perfil de calidad aprobado de un repositorio, sus escenarios anteriores ya no se pueden medir (evaluación inconclusa): hacen falta experiencias nuevas |
| L-121 | 11 | Hay dos conjuntos de patrones de credenciales (`extensions.findSecrets` y `redactSecrets` de `learning/experience`). **Resuelto**: una sola tabla de patrones de credenciales |
| L-122 | 11 | Las tareas y copias de trabajo de las repeticiones quedan en el directorio de estado. **Resuelto en MVP 12** para las copias: `hdp maintenance clean` (ver L-141) |
| L-123 | 11 | Las versiones de tecnología con que se evaluó un candidato se guardan en la evaluación, no en `validation.testedTechnologyVersions` del manifiesto que se instala. **Se queda así a propósito** (M-52) |
| L-124 | 11 | El permiso de aprendizaje es por repositorio, no por ruta ni por clasificación de los datos. Revocarlo deja de usar las experiencias, no las borra |
| L-125 | 11 | Un texto que ya fue candidato no se vuelve a proponer; si su evaluación quedó inconclusa hay que reevaluar ese candidato (`hdp skill evaluate`) |
| L-126 | 12 | Un experimento repite cada escenario una vez por configuración. Con el proveedor determinista la diferencia de tokens es idéntica en todos los escenarios y el intervalo bootstrap no tiene anchura; con un modelo real, una repetición no separa ruido de efecto. **Resuelto**: `metaHarness.experiments.repetitions`, diferencias pareadas por repetición y la misma regla de ruido |
| L-127 | 12 | Cada repetición recibe el presupuesto de tokens de la tarea original en ambos brazos: un experimento sobre los presupuestos por tier no mide nada. **Resuelto**: cada brazo recibe el presupuesto de su propia configuración |
| L-128 | 12 | El check de un incidente no entra solo al perfil de calidad del repositorio. La tarea de corrección se verifica con el perfil aprobado, que puede no ejecutarlo; quien juzga el fix es `hdp incident verify`. **Resuelto**: `hdp incident contract --write --profile` propone el check en el perfil de calidad; una persona lo aprueba con `hdp quality approve` |
| L-129 | 12 | Restaurar una copia del estado es manual: con el harness cerrado, reemplazar `hdp.sqlite` y `artifacts/`. `verify-backup` dice cuántos eventos se perderían. **Resuelto**: `hdp maintenance restore` |
| L-130 | 12 | El journal es append-only por triggers de SQLite y no está firmado ni encadenado: quien es dueño del archivo puede quitar el trigger. La auditoría detecta huecos en la secuencia, credenciales y eventos sin principal; no una reescritura cuidadosa. **Resuelto**: el journal es una cadena de hashes; la auditoría la recalcula y la compara con las copias del estado y con anclas guardadas fuera. Sin copia ni ancla, el control queda «no verificable» |
| L-131 | 12 | `hdp diagnose` atribuye cada final de run a un componente con reglas sobre lo registrado (motivo de parada, políticas falladas, ediciones rechazadas). No es inferencia causal ni usa un modelo |
| L-132 | 12 | En el perfil de tokens, el contenido por tipo y por skill es la estimación hecha al ensamblar el contexto, no comparable token a token con lo cobrado; no hay desglose por herramienta ni por salida de herramienta |
| L-133 | 12 | La suite de eficiencia son 6 tareas pequeñas de un solo repositorio JavaScript. Con el solucionador de referencia mide al harness, no a un modelo; con el proveedor por defecto nada se resuelve |
| L-134 | 12 | El benchmark de escalabilidad mide una tarea local y el impacto de un contrato con N repositorios. No hay benchmark de tareas que cambien varios repositorios (change sets) |
| L-135 | 12 | El benchmark de tecnología son 10 casos npm sobre fixtures fechados; lo que no cubre está en `notCovered` (typosquatting, documentación de otra versión, runtime sin soporte, release comprometida después de admitida, registry privado, cambios de schema MCP, upgrade mayor y su rollback) |
| L-136 | 12 | Tras promover o revertir, un harness ya abierto se niega a medir, promover o revertir, pero seguiría ejecutando tareas con la configuración con que se abrió. El CLI abre uno por comando; un proceso largo (`hdp mcp serve`) hay que reiniciarlo. **Resuelto**: tareas, runs, verificación y herramientas se niegan si la configuración ya no es la del disco |
| L-137 | 12 | Un experimento solo cambia `harness.yaml`. Packs, skills, prompts, políticas y código no se pueden medir por este camino |
| L-138 | 12 | Los incidentes se deduplican por el identificador de origen y se importan de uno en uno desde un archivo; no se correlacionan con despliegues, versiones ni telemetría |
| L-139 | 12 | El mantenimiento informa de lo que ve en el estado local. No detecta versiones nuevas de modelos, del Claude CLI, de adaptadores ni del propio HDP, ni propone migraciones del harness |
| L-140 | 12 | Una ablation de un mecanismo que las tareas del workspace no usan termina sin diferencia medible (ocurre con `no-repository-map` en los fixtures): dice que no se observó beneficio aquí, no que el mecanismo sobre |
| L-141 | 12 | Las tareas que un experimento repite y sus copias quedan hasta `hdp maintenance clean`; las tareas en sí (registros, evidencia) no se borran nunca |
| L-142 | – | Codex informa lo que gastó solo al terminar y no cuenta sus llamadas. El corte por presupuesto es una estimación por lo bajo (pasos vistos × lo que una llamada relee): no corta antes de tiempo, pero una invocación puede terminar por encima del límite, y entonces el presupuesto queda bloqueado después del hecho |
| L-143 | – | El agente de Codex ejecuta comandos de shell dentro de su propio sandbox (sin red, escritura solo en la copia), pero puede leer lo que el usuario puede leer. El de Claude no tiene shell: solo lee y edita archivos de la copia |
| L-144 | – | Los tokens brutos de un CLI son sobre todo relectura de caché (91 % en la ejecución de Codex). El presupuesto los cuenta, como manda la especificación (§13.1), así que no es comparable entre CLI: la misma tarea costó 22.297 con Claude y 175.868 con Codex |
| L-145 | – | Con un CLI de suscripción `hdp audit system` no certifica: AUD-03 queda «no verificable», porque el consumo de un CLI se conoce después y no se limita antes de cada llamada. Es el uso previsto de HDP, y el control dice la verdad sobre él |
| L-146 | – | Lo que el agente anfitrión (Claude Code, Codex) infiere por su cuenta no pasa por HDP: no está en el ledger ni lo limita ningún presupuesto. En la sesión integrada real de Claude fueron unos 230.000 tokens brutos, casi todo relectura de su propio prompt y de los conectores de la cuenta. El presupuesto de HDP rige en el modo delegado (`task_delegate`) |
| L-147 | – | En el modo integrado el agente tiene la terminal de la persona: puede editar cualquier archivo que ella pueda y escribir un comando `hdp` que es de la persona (aprobar un perfil, conceder acceso). Las instrucciones le dicen que no lo haga y un hook (`hdp hook guard`) rechaza esos comandos, pero el hook es una barrera contra descuidos e instrucciones inyectadas, no un límite: otro lenguaje (`python -c`), un script o un alias lo rodean. Lo que no puede es obtener un PASSED que el motor no dé (M-63) |
| L-148 | – | Una tarea abierta desde una sesión no lleva especificación propia: se verifica con el alcance y los checks del repositorio, sin criterios de aceptación de la tarea. Que el agente los declarase sería dejarle definir cómo se le juzga (M-67) |
| L-149 | – | Los archivos que escribe `hdp integrate` nombran rutas de esta instalación (Node y `apps/cli/main.ts`). Mover HDP o cambiar de Node obliga a repetir `hdp integrate`. Si `.mcp.json` ya estaba en el repositorio, la entrada de HDP aparece como un cambio sin confirmar |
| L-150 | – | Se integran Claude Code, Codex, OpenCode y agy (Gemini), los CLI instalados en esta máquina |
| L-151 | – | En el modo delegado desde Claude Code, HDP lanza otro `claude` dentro del servidor que Claude Code inició. Funcionó en la prueba real (28.157 tokens, 18 s), pero una tarea larga depende del tiempo que el agente anfitrión espere a una herramienta: en Codex se fija en una hora; en Claude Code no se configura desde el proyecto |

## Mejoras y correcciones propuestas

| ID | MVP | Mejora |
|---|---|---|
| M-01 | 1 | Calibrar `fixedOverheadTokens` del adaptador a partir del baseline en lugar de un valor fijo |
| M-02 | 1 | Repetir cada escenario del baseline N veces y reportar variabilidad (los tokens de *thinking* varían) |
| M-03 | 1 | Comando para desbloquear un presupuesto bloqueado por incidente del proveedor. **Hecho**: `hdp budget unblock <TAREA> --reason TEXTO`; un presupuesto por encima de su límite hay que ampliarlo antes |
| M-04 | 1 | Exportación OpenTelemetry de eventos y consumo |
| M-05 | 1 | Sustituir el test de arquitectura propio por dependency-cruiser cuando exista el pack TypeScript |
| M-06 | 2 | Extraer los nombres de los tests fallidos de la salida del runner en lugar de mostrar las últimas líneas. **Hecho**: las líneas que nombran fallos se muestran antes de las últimas líneas de la salida |
| M-07 | 2 | Guardar el contenido aprobado de los archivos protegidos (no solo su digest) para poder mostrar el diff exacto |
| M-08 | 3 | Adaptador SCIP o Tree-sitter para consumidores y símbolos entre repositorios, en lugar de inferencia textual |
| M-09 | 3 | Descubrir contratos OpenAPI/Protobuf/AsyncAPI presentes en los repositorios y proponerlos para el manifiesto |
| M-10 | 4 | Excepciones de admisión aprobadas por un usuario, con vencimiento (`hdp deps approve`) |
| M-11 | 4 | Consultas por lotes a OSV (`querybatch`) para escanear inventarios grandes con menos peticiones |
| M-12 | 5 | Medir el recall de la recuperación con un conjunto de tareas con «alcance de oro», no solo un caso por fixture |
| M-13 | 5 | Añadir `findReferences` y tests relacionados al índice (requiere adaptador AST/LSP/SCIP, ver M-08) |
| M-14 | 6 | Protocolo de edición por fragmentos (buscar/reemplazar) para archivos grandes, con el mismo control de alcance |
| M-15 | 6 | Alimentar el router de modelos con resultados medidos por tier y categoría (llega con MVP 12) |
| M-16 | 6 | Ejecutar `claude-code-agent` con `stream-json` para registrar cada turno y cortar al superar un umbral, en vez de conocer el uso solo al final. **Hecho**: ver D-11 |
| M-17 | 6 | Aviso en el handoff cuando el parche toca archivos que ningún criterio de aceptación ni hallazgo justifica (L-46) |
| M-18 | 7 | Modo contenedor para Code Mode y para herramientas CLI, reutilizando el sandbox de contenedor del MVP 2 |
| M-19 | 7 | Bucle de herramientas para el agente de protocolo del runtime (pedir una tool, recibir la vista compacta, seguir) |
| M-20 | 7 | Importador que proponga un manifiesto a partir de `--help` de una CLI o de un documento OpenAPI, para revisión |
| M-21 | 7 | Declarar en cada adaptador de modelo si es local o externo, y usarlo para las fuentes de knowledge en vez de asumirlo. **Hecho**: `location` en las capacidades de cada adaptador |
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
| M-34 | 9 | Comprobar la deriva del lock también en `verify` y en las llamadas a herramientas (L-88). **Hecho**: ver L-88 |
| M-35 | 9 | Perfil de organización desde una ubicación administrada y verificable, no una variable de entorno (D-24) |
| M-36 | 10 | Entregar un lote como rama y PR por repositorio mediante el `ChangeHost`, reutilizando la saga de change sets (D-31, D-16) |
| M-37 | 10 | Regenerar lockfiles con el gestor de paquetes en sandbox, con registry aprobado y sin scripts de instalación (D-29, L-98) |
| M-38 | 10 | Ordenar las cohortes con el grafo del sistema y la criticidad de cada componente (L-101) |
| M-39 | 10 | Validar el SBOM contra el schema oficial y añadir VEX con las excepciones vigentes (L-92, L-93) |
| M-40 | 10 | Incluir recetas en `harness.lock` y en la exportación del harness; recetas sobre el árbol sintáctico mediante un adaptador (L-97, D-26) |
| M-41 | 10 | Hacer de `approvedRegistries` un control tipado (`subset`) de las capas (L-95). **Hecho**: ver L-95 |
| M-42 | 10 | Avisar con antelación de excepciones y líneas de soporte próximas a vencer (`hdp lifecycle report --within 30d`). **Hecho**: `hdp lifecycle report --within 30d` |
| M-43 | 10 | Invalidar la evidencia de un lote cuando cambian el perfil de calidad o la receta (L-105). **Hecho**: ver L-105 |
| M-44 | 11 | Adaptador de SkillOpt detrás del puerto `SkillOptimizer`, ejecutado fuera de línea y con el mismo guardián de propuestas (D-32) |
| M-45 | 11 | Inyectar en el bundle de contexto la memoria verificada relevante para la tarea, con presupuesto propio (L-110). **Hecho**: ver L-110 |
| M-46 | 11 | Repetir cada escenario N veces por variante y exigir un mínimo de escenarios según el riesgo de la skill (L-113, D-35). **Hecho**: repeticiones configurables y regla de ruido (D-35). El mínimo de escenarios según el riesgo no se hizo |
| M-47 | 11 | Variantes de una skill por modelo y por versión de tecnología, elegidas por el router (L-109) |
| M-48 | 11 | Lanzar `knowledge refresh` al entregar un lote y al reindexar, y reevaluar automáticamente las skills marcadas `revalidate` dentro del presupuesto del pipeline (L-116, L-119) |
| M-49 | 11 | Un solo conjunto de patrones de credenciales para extensiones, memoria y experiencias (L-121). **Hecho**: ver L-121 |
| M-50 | 11 | Limpieza de tareas y copias de trabajo de repeticiones antiguas (L-122). **Hecho en MVP 12**: `hdp maintenance report` y `hdp maintenance clean` |
| M-51 | 11 | Avisar de las subclaves de `skills.optimization` que no tienen efecto (L-107). **Hecho**: ver L-107 |
| M-52 | 11 | Escribir en el manifiesto promovido las versiones de tecnología con que se evaluó (L-123). **No se hará**: el manifiesto instalado tiene que ser byte a byte el que se evaluó (el digest de la skill cubre `SKILL.md` y el manifiesto). Las versiones probadas quedan en el registro de la evaluación, que es de donde las lee el grafo de conocimiento |
| M-53 | 12 | Repetir cada escenario N veces por configuración y exigir un mínimo según el riesgo del cambio; prueba pareada sobre las repeticiones (L-126, D-39). **Hecho**: ver L-126 |
| M-54 | 12 | Experimentos sobre presupuestos por tier: que cada brazo reciba el presupuesto de su propia configuración (L-127). **Hecho**: ver L-127 |
| M-55 | 12 | Proponer el check de un incidente como entrada del perfil de calidad, para que una persona lo apruebe y la tarea se verifique con él (L-128). **Hecho**: ver L-128 |
| M-56 | 12 | `hdp maintenance restore`, con verificación previa y copia del estado que se reemplaza (L-129, D-42). **Hecho**: ver L-129 |
| M-57 | 12 | Encadenar el journal por hash y firmar el último eslabón, para que una reescritura sea detectable (L-130, D-40). **Hecho**: ver L-130. El último eslabón no se firma con una clave: se compara con copias y anclas |
| M-58 | 12 | Recargar la configuración en procesos largos cuando `harness.yaml` cambia, o negarse a iniciar tareas hasta reiniciar (L-136). **Hecho**: ver L-136 |
| M-59 | 12 | Desglose de tokens por herramienta y contenido medido con el contador del proveedor (L-132) |
| M-60 | 12 | Ampliar la suite de eficiencia (más tareas, otros lenguajes, tareas multi-repositorio) y publicar sus resultados con un modelo real (L-133, L-134, D-37, D-38) |
| M-61 | 12 | Importar incidentes desde una plataforma y correlacionarlos con versiones desplegadas (D-36, L-138) |
| M-62 | 12 | Aviso de versiones nuevas del runtime, del Claude CLI y de los modelos configurados, con el experimento que habría que repetir (L-139) |
| M-63 | – | Hooks del agente anfitrión que nieguen los comandos `hdp` que son de la persona (L-147). **Hecho** para Claude Code (`.claude/settings.local.json`) y Codex (`.codex/config.toml`), verificado con los dos CLI reales: `hdp hook guard` rechaza `approve`, `apply`, `quality approve`, `budget expand`, `repo grant`… en cualquier forma de invocar hdp. **Recordatorio de verificar, hecho** (`hdp hook stop`, evento Stop de Claude Code y Codex): una sola vez por parada, y solo si el agente abrió una tarea con `task_open` en las últimas 12 horas, con alcance de escritura, que no canceló, no delegó y sin evidencia que pase y esté vigente. Observado una vez con Claude real. Claude Code, Codex y agy lo tienen; en OpenCode no hay equivalente (L-156) |
| M-64 | – | `hdp init --agent <cli>`: dejar un proyecto listo en un comando. **Hecho**: concede escritura, crea `harness.yaml` con el CLI y su consentimiento (si no existía; si existe no lo toca y avisa), propone el perfil de calidad sin aprobarlo e integra. Aprobar el perfil sigue siendo de la persona |
| M-65 | – | `hdp chat` y `hdp run "texto"`: el modo gestionado. **Hecho**: `hdp run "texto" [--repo] [--profile] [--max-tokens]` abre la tarea y la ejecuta con `agents.runs`; `hdp chat` lo hace por petición y ofrece `/patch`, `/approve`, `/apply`, `/budget`, `/profile`. Verificado con Claude real (VERIFIED, 28.071 tokens, aplicado con `/apply`) |
| M-66 | – | Perfiles de uso. **Hecho**: `economical` (una estrategia de ejecución más barata de verdad: un intento, sin reparaciones, sin escalado y sin plan previo con un solo repositorio; la corrida puede quedar sin completar y lo dice), `balanced`, `thorough` (riesgo mínimo medio) y `critical` (riesgo alto: checks más estrictos y aprobación de una persona). Un perfil solo sube el riesgo que el clasificador encontró, nunca lo baja. Corrida real con OpenCode y `economical`: se detuvo en el tope de 102.000 tokens tras 5 llamadas, sin terminar (`budget-exhausted`) |
| M-67 | – | Criterios de aceptación para tareas de sesión que declare la persona y no el agente: por ejemplo un `spec.yaml` aprobado del repositorio que `task_open` pueda nombrar (L-148) |
| M-68 | – | Integración con OpenCode. **Hecho** (`hdp integrate opencode`, `opencode.json` con `mcp.servers`): OpenCode 2.4.3 conecta con el servidor y, con un modelo real (`opencode-go/claude-haiku-5-5`), abrió una tarea con `task_open` y la verificó con `task_verify` (PASSED). Sus comandos de persona se rechazan con reglas `permission.bash` generadas desde el registro del CLI; verificado con OpenCode real (`quality approve` → `Permission denied`, `budget show` corrió). Gemini sigue sin instalar (M-69) |
| L-152 | – | Codex pide confiar en un hook de proyecto la primera vez; hasta que la persona lo acepta el hook no corre. Se verificó con `--dangerously-bypass-hook-trust` solo en la invocación de prueba |
| L-153 | – | OpenCode tiene proveedor en HDP (`opencode` y `opencode-agent`, monitored con consentimiento), con el modelo que se nombre en `agents.models.<proveedor>.default` (`provider/model`): el modelo por defecto de OpenCode falló en esta cuenta por un ajuste de privacidad que HDP no toca. Corrida real completa: `hdp run` con `balanced` y `opencode-go/claude-haiku-5-5` terminó y verificó con 134.500 tokens y 6 llamadas (cada llamada del CLI lee unos 15.400 tokens propios). `hdp init --agent opencode --model …` escribe el modelo en un `harness.yaml` nuevo |
| L-155 | – | El agente de OpenCode ya no corre con `--auto`: HDP le da, solo para esa ejecución (`OPENCODE_CONFIG_CONTENT` con `--standalone`, nunca un archivo del proyecto), una tabla de permisos que permite leer y editar y niega el shell, la red y las rutas fuera de la copia. Verificado con OpenCode real: editó, y `bash` quedó sin herramienta. Como en los demás CLI, puede leer lo que el usuario puede leer |
| L-156 | – | OpenCode no tiene recordatorio de verificar: sus plugins de proyecto (`.opencode/plugins/`) se cargan como módulo pero, con la API que HDP pudo inferir de OpenCode 2.4.3, no se invocaron los hooks; sin documentación no se adivina más. Las reglas de permiso que rechazan sus comandos ya cubren `--cwd` y otras opciones delante del comando (verificado con OpenCode real); un comando armado en una variable las rodea (L-147) |
| L-157 | – | Resuelto: en OpenCode `reasoning` no está dentro de `output` (en 4 de 8 pasos medidos era mayor: 428 frente a 163), así que HDP lo suma. En agy sí está dentro (`thinking_tokens` 1.089 de 1.186 de salida) y no se suma |
| L-158 | – | Corregido un fallo que existía: con un agente que trabaja en el repositorio (`claude-code-agent`, `codex-agent`, `opencode-agent`) y estrategia `planned`, HDP pedía un plan al agente sin directorio de trabajo y la corrida quedaba bloqueada (`provider-error`). Ahora esos agentes planifican dentro de su propio bucle y HDP no les pide plan previo; el plan derivado del grafo de dependencias sigue aplicándose |
| M-69 | – | Gemini es `agy` (Antigravity CLI 1.5.22, instalado): **hecho** el proveedor (`agy`, `agy-agent`) y la integración (`hdp integrate agy`, `hdp init --agent agy`). Corrida real: `hdp run` con `balanced` y `gemini-4-hydrogen-medium` terminó y verificó con 260.595 tokens (casi todo lectura de caché) y 13 de 15 llamadas; el modelo de `agy models` es el que se nombra |
| L-159 | – | `agy` tiene una herramienta de búsqueda web (`search_web`) que ninguna regla de permiso bloquea (probado con `search_web`, `search_web(*)` y `read_url(*)`) y `--settings` no acepta `hooks`: el agente puede mandar el texto de su consulta a la web aunque no tenga shell. No lee archivos locales por esa vía. HDP lo avisa en `integrate`/`init`; solo se evita no usando `agy-agent` |
| L-160 | – | Los servidores MCP de `agy` viven en la configuración de la persona, no en el proyecto (comprobado: no lee `.agents/mcp_config.json` ni `.mcp.json`). `hdp integrate agy` solo imprime el comando `agy mcp add` (nombre por carpeta, `hdp-<carpeta>-<hash>`); escribe allí únicamente con `--register` (también en `hdp init --agent agy --register`), y `--remove` quita el que HDP registró. `agy -p` no puede preguntar por las herramientas: `hdp agy "texto"` lo lanza con las de ese servidor permitidas solo para esa ejecución; en la interfaz agy pregunta. Los hooks de la carpeta solo corren si la persona la ha confiado (HDP solo lo lee). Si Gemini se queda corto de llamadas (13 de 15 en la prueba real), se sube `tasks.tiers.T3.maxModelCalls` en `harness.yaml` |
| L-154 | – | `hdp chat` lee una línea por petición y no muestra el avance de un run largo hasta que termina; Ctrl-C lo cancela |
