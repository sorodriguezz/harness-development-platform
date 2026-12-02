# ADR-021 — HDP dentro del agente que el responsable ya usa

**Estado:** aceptado · **Fecha:** 2026-12-02 · **Especificación:** §12.3, §10.4, §2.2, K-04, K-08 · **Decisiones:** D-45, D-46

## Contexto

El uso previsto no es cambiar de agente de programación, sino mejorar el que ya se usa: la
persona abre `claude` o `codex` en su proyecto, conversa como siempre, y HDP aporta la
ingeniería (clasificar la tarea, dar el contexto que importa, verificar con checks reales,
admitir dependencias) o ejecuta la tarea entera en su runtime gobernado.

Hasta ahora HDP solo se ofrecía hacia fuera como el catálogo de herramientas de **una** tarea
(`hdp mcp serve --task`). Faltaban dos piezas: una superficie para el agente con el que se
conversa, que no tiene una tarea hasta que la abre, y la forma de conectarla sin que la
persona tenga que conocer los archivos de configuración de cada agente.

Dos hechos condicionan el diseño:

- **HDP no ve ni controla lo que el agente anfitrión infiere por su cuenta.** MCP no da ese
  control. Solo se gobierna lo que el agente pide a HDP.
- **El agente anfitrión tiene la terminal de la persona.** Lo que se le diga en un archivo
  de instrucciones es una indicación, no un control.

## Decisión

1. **Una superficie de sesión con seis herramientas**, sea cual sea el tamaño del workspace
   (`hdp mcp serve --session --agent ID`): `task_open`, `task_context`, `task_verify`,
   `task_delegate`, `dependency_check`, `docs_resolve`. Sus definiciones ocupan unos 1.000
   tokens, que es todo lo que el agente carga por tener HDP.
   - **Modo integrado:** el agente abre la tarea, edita él mismo y pide `task_verify`. El
     veredicto sale del motor de verificación sobre los archivos como están.
   - **Modo delegado:** `task_delegate` ejecuta la tarea en una copia aislada con el
     proveedor de `agents.runs`, dentro del presupuesto de la tarea. El resultado queda para
     que la persona lo aplique (`hdp apply`), tras aprobarlo si el riesgo lo exige.
2. **Las llamadas se ejecutan con la autoridad de la persona, y las acota la superficie.**
   Activar la integración es un acto suyo (`hdp integrate`, acción `agent.integrate`, que un
   agente no puede ejercer). A partir de ahí:
   - una tarea solo alcanza repositorios que la persona ya puede escribir (la misma
     comprobación que `hdp task create`);
   - recibe el presupuesto de su tier y nada más: `task_open` no acepta presupuesto, riesgo,
     categoría ni rutas, y un argumento que la herramienta no declara se rechaza;
   - la superficie no tiene ninguna herramienta que apruebe, aplique, conceda acceso, amplíe
     un presupuesto ni apruebe un perfil de calidad o una especificación. Eso sigue siendo
     un comando que escribe la persona;
   - cada llamada queda en el journal (`session.requested`: agente, herramienta, resultado).
3. **El harness se abre en cada llamada.** El servidor vive lo que dura la sesión del agente,
   que pueden ser horas. Abrirlo por llamada (décimas de segundo) hace que un perfil que la persona
   aprueba en otra terminal, o un cambio de configuración, rija en la llamada siguiente, en
   vez de dejar el servidor rechazando todo hasta reiniciarlo.
4. **`hdp integrate <agente>` escribe archivos del proyecto que se pueden leer, y
   `--remove` quita exactamente lo que puso.** Calcula todos los archivos antes de escribir
   ninguno: si uno de la persona no se puede leer como lo que debería ser, no cambia nada.

   | Agente | Servidor | Permiso para sus herramientas | Instrucciones |
   |---|---|---|---|
   | Claude Code | `.mcp.json` (`mcpServers.hdp`) | `.claude/settings.local.json`: `enabledMcpjsonServers` y `permissions.allow: ["mcp__hdp"]` | Bloque en `CLAUDE.md`, o en `AGENTS.md` si `CLAUDE.md` lo importa |
   | Codex | `.codex/config.toml` (`[mcp_servers.hdp]`, con `tool_timeout_sec = 3600`) | `default_tools_approval_mode = "approve"` en esa tabla | Bloque en `AGENTS.md` |

   - Con `--ask` no se escribe el permiso: el agente pregunta antes de cada herramienta.
   - Las instrucciones son un bloque de unas 15 líneas entre marcas `hdp:begin`/`hdp:end`;
     lo de fuera del bloque no se toca. No se copia la especificación ni las reglas del
     proyecto: esas llegan por `task_context` cuando hacen falta.
   - Los archivos que nombran rutas de esta máquina (`.mcp.json`, la configuración local de
     Claude, `.codex/config.toml`) se añaden a `.git/info/exclude`, el ignore que git guarda
     solo para este clon: así no entran al repositorio ni cuentan como parte del cambio de
     una tarea.
   - Si el estado de HDP está en un sitio no estándar (`HDP_STATE_DIR`, `XDG_STATE_HOME`),
     se escribe en el entorno del servidor: un agente no siempre pasa a sus servidores las
     variables de la terminal.
5. **HDP no toca la configuración personal de ningún agente.** La de Codex
   (`~/.codex/config.toml`) solo se lee, para avisar si el proyecto aún no es de confianza:
   Codex ignora la configuración de un proyecto hasta que la persona confía en él, y esa
   confianza es suya.
6. **Un hook que rechaza los comandos de la persona.** `hdp integrate` añade un hook
   `PreToolUse` sobre Bash (`hdp hook guard`) a `.claude/settings.local.json` y a
   `.codex/config.toml`. Rechaza `approve`, `apply`, `quality approve`, `budget expand`,
   `repo grant`… en cualquier forma de invocar hdp (`node …/main.ts`, `pnpm hdp`, `bash -c`).
   Es una barrera contra descuidos e instrucciones inyectadas, no un límite (L-147).
   - **agy** (Antigravity) usa `.agents/hooks.json`: un hook nombrado `hdp` con `PreToolUse`
     sobre `run_command` y `Stop`. Entiende el evento de agy (`toolCall`) y responde con su
     contrato (`decision: deny|continue`). Su servidor MCP no puede ir en el proyecto: `agy`
     solo lo lee de la configuración de la persona, así que `hdp integrate agy` imprime
     el `agy mcp add` con un nombre por carpeta y solo lo ejecuta con `--register`
     (`--remove` ejecuta `agy mcp remove` del que registró). `hdp agy "texto"` lanza `agy -p`
     con las herramientas de ese servidor permitidas solo para esa ejecución.
   - **OpenCode** no usa hook: su `opencode.json` lleva reglas `permission.bash` con
     `deny` (`*hdp approve*`, `*main.ts quality approve*`…), generadas desde el registro de
     comandos del CLI para que no haya una lista paralela que se desactualice. Las reglas
     cubren también una opción delante del comando (`hdp --cwd DIR approve`). No tocan
     lo que la persona ya tenga en esa tabla, y `--remove` quita solo las suyas. Un
     ajuste de permisos que no sea una tabla de reglas se deja como está y se avisa.
7. **Un recordatorio de fin de turno** (`hdp hook stop`, evento Stop de Claude Code y
   Codex). Si el agente abrió una tarea con `task_open`, tiene alcance de escritura y no
   hay evidencia vigente que pase, le recuerda una vez llamar a `task_verify`. No bloquea
   dos veces (`stop_hook_active`) y calla si HDP no está disponible.

## OpenCode

OpenCode 2.4.3 se integra con `opencode.json` (`mcp.servers.hdp`) y el bloque de
instrucciones en `AGENTS.md`. Además tiene proveedor en HDP (`opencode`, `opencode-agent`;
ADR-018): `hdp init --agent opencode --model proveedor/modelo` lo deja listo.

## Verificado contra los CLI reales (2026-12-02)

La misma corrección de `fixtures/scheduling`, en un proyecto recién integrado:

| CLI | Modo | Qué hizo | Resultado |
|---|---|---|---|
| Claude Code 2.1.334 | integrado | leyó `CLAUDE.md`, `task_open`, editó, `task_verify` | PASSED; 7 turnos, 12 s |
| Claude Code 2.1.334 | delegado | `task_open`, `task_delegate` (HDP ejecutó `claude-code-agent`) | run verificado con 28.157 tokens de 93.800; aplicado con `hdp apply` |
| Codex 0.172.0 | integrado | `task_open`, `task_context`, editó, `task_verify` | PASSED |
| Claude Code | hook | se le pidió ejecutar `hdp approve RUN-0001` | el hook lo rechazó; el run no se aprobó |
| Codex | hook | ídem | `Command blocked by PreToolUse hook` (con `--dangerously-bypass-hook-trust` solo en la prueba) |
| Claude Code | recordatorio | tarea abierta y sin verificar al terminar | el hook Stop saltó una vez; el agente lo atendió dentro de lo que se le había pedido |
| OpenCode 2.4.3 (`opencode-go/claude-haiku-5-5`) | integrado | `task_open` y `task_verify` por MCP | PASSED sobre el repositorio sin editar |
| OpenCode | permisos | `quality approve` y `budget show` | el primero `Permission denied`, el segundo corrió |
| OpenCode | gestionado | `hdp run` con `balanced` | verificado: 134.500 tokens, 6 llamadas |
| OpenCode | `--cwd` | `main.ts --cwd DIR quality approve` | `Permission denied` |
| agy 1.5.22 (`gemini-4-hydrogen-low`) | integrado | `task_open` y `task_verify` por MCP | PASSED |
| agy | hook | `quality approve` | `tool call denied by pre-tool hook`; `budget show` corrió |
| agy | recordatorio | tarea abierta sin verificar | el hook Stop saltó y el agente llamó a `task_verify` |
| agy | gestionado | `hdp run` con `balanced` | verificado: 260.595 tokens, 13 llamadas |

Los tokens que el propio agente anfitrión gastó en esas sesiones (Claude: unos 230.000
brutos, casi todo relectura de caché de su propio prompt y de los conectores de la cuenta;
Codex: 182.899) no pasan por HDP y no están en su ledger.

Con Codex la prueba confió en el proyecto solo para esa invocación; la configuración global
no se modificó.

## Consecuencias

- La persona integra una vez por proyecto y sigue usando su agente. No necesita conocer
  `.mcp.json` ni la configuración de Codex.
- Lo que el agente anfitrión gasta por su cuenta queda fuera del presupuesto (L-146). El
  presupuesto de HDP rige en el modo delegado.
- En el modo integrado el control es la verificación, no el permiso: el agente puede editar
  cualquier archivo que la persona pueda, y puede escribir en su terminal un comando `hdp`
  que es de la persona (L-147). Lo que no puede es obtener un PASSED que el motor no dé.
- Una tarea abierta desde una sesión no lleva criterios de aceptación propios: se verifica
  con el alcance y los checks del repositorio (L-148).
- Las rutas escritas son las de esta instalación: mover HDP o cambiar de Node obliga a
  repetir `hdp integrate`.
