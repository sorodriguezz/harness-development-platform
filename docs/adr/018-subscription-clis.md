# ADR-018 — Los CLI con suscripción son el camino de la inferencia real

**Estado:** aceptado · **Fecha:** 2026-12-02 · **Especificación:** §13.1, §13.4, §13.5, ECO-007, ECO-008 · **Decisiones:** D-02, D-04, D-11, D-34, D-44

## Contexto

HDP se construye para usarse con los CLI que el responsable ya paga con una suscripción
(Claude, Codex y similares), no con modelos por clave de API. Un CLI es un agente externo:
decide por dentro cuántas llamadas al modelo hace, así que solo puede correr `monitored`
(§13.5). Eso deja dos problemas que la especificación no resuelve sola:

- **No hay techo.** En la primera ejecución real una corrección de una línea gastó 24.549
  tokens con 15.000 autorizados.
- **Los presupuestos por tier no alcanzan.** Dimensionan el trabajo suponiendo que HDP
  controla el contexto. Un CLI envía además, en cada llamada, sus propias instrucciones y
  herramientas, y relee el prompt que se le dio.

El mismo día se añadió y se retiró un proveedor por API (`anthropic-api`): el responsable no
usa claves de API, de modo que nunca se habría ejecutado contra el servicio. Está en el
historial (commit `0f0a0bd`).

## Decisión

1. **Proveedores reales: `claude-code`, `claude-code-agent`, `codex`, `codex-agent`.** Los dos
   primeros usan el Claude CLI; los otros, `codex exec`. Los `-agent` editan archivos por sí
   mismos dentro de la copia aislada de un run; los otros contestan una inferencia. Todos
   usan el login de la suscripción: las variables de clave de API no se les pasan.
2. **Solo se escribe un adaptador para un CLI instalado que se pueda ejercitar de verdad.**
   Sus capacidades se miden, no se suponen. Hoy: `claude` 2.1.334 y `codex` 0.172.0.
3. **`agents.runs` nombra al que ejecuta las tareas**; `agents.default`, al de las
   inferencias sueltas (clasificación, `hdp infer`, el optimizador). Ambos necesitan
   consentimiento en `agents.governance.monitoredConsent`.
4. **El presupuesto permite lo que cada llamada relee.** Por la fórmula de §13.1 (n llamadas
   cuestan n veces el contexto inicial), a los tokens del tier se suma, por cada llamada que
   el tier permite, lo que el proveedor de las tareas añade por su cuenta
   (`fixedOverheadTokens`, medido) y, si es un agente que lleva su propio bucle, el contexto
   que HDP le da (`context.budgetByTier`). Un límite que una persona pone a mano
   (`--max-tokens`) no se toca. Con el proveedor que no llama a ningún CLI nada cambia.

   | Proveedor de las tareas | Añade por llamada | T2 (15.000 de trabajo, 8 llamadas) |
   |---|---|---|
   | `native-governed` | 0 | 15.000 |
   | `claude-code-agent` | 3.850 + 6.000 de contexto | 93.800 |
   | `codex-agent` | 18.300 + 6.000 de contexto | 209.400 |

5. **El agente se detiene donde termina el presupuesto.** El gateway le pasa un techo para
   la llamada: lo reservado más lo libre en todos los límites, sin tocar la reserva de
   finalización.
   - Claude informa cada turno (`stream-json`): cuando la suma lo alcanza, se mata el
     proceso y se liquida lo visto.
   - Codex informa solo al terminar. HDP ve los pasos que completa (comandos, cambios de
     archivo) y lo detiene cuando una llamada más, a lo que una llamada relee como mínimo,
     pasaría el techo. Lo que se liquida entonces es esa estimación, marcada `estimated`.
6. **Cada proveedor declara dónde corre.** El optimizador de skills no envía experiencias a
   un proveedor externo salvo `skills.optimization.allowExternalModel: true`.

## Evidencia

Pruebas con dobles de cada CLI (`tests/support/fake-claude.ts`, `tests/support/fake-codex.ts`)
sobre resultados capturados de los CLI reales. Ejecuciones reales del 2026-12-02, todas la
misma corrección T2 de `fixtures/scheduling`:

| CLI | Autorizado | Resultado | Llamadas | Tokens brutos |
|---|---|---|---|---|
| Claude (antes del corte) | 15.000 | terminó; exceso registrado | 6 | 24.549 |
| Claude | 15.000 | detenido, `budget-exhausted` | 2 | 12.901 |
| Claude | 40.000 | terminado y verificado | 4 | 22.052 |
| Claude, presupuesto por defecto | 45.800 | terminado y verificado | 4 | 22.297 |
| Codex, presupuesto por defecto | 161.400 | terminado y verificado; **pasó el límite** | ≥5 | 175.868 |

Las dos últimas se hicieron cuando el presupuesto solo sumaba lo que el CLI añade. La de
Codex mostró que también relee el contexto que se le da (159.616 de sus 175.868 tokens son
lectura de caché), y por eso se sumó el contexto del tier: con la regla actual su límite es
209.400. Esa última cifra no se volvió a ejecutar.

## Consecuencias y límites

- Los tokens brutos no son comparables entre CLI: la misma tarea costó ocho veces más en
  Codex que en Claude, casi todo relectura de caché. La especificación manda contarla
  (§13.1), y el presupuesto la cuenta.
- Con Codex el corte es una estimación por lo bajo: no corta antes de tiempo, pero una
  invocación puede terminar sobre el límite; se sabe cuando informa, y el presupuesto queda
  bloqueado hasta que una persona lo amplíe (L-142).
- El agente de Codex tiene shell dentro de su propio sandbox (sin red, escritura solo en la
  copia) y puede leer lo que el usuario puede leer. El de Claude solo lee y edita archivos
  de la copia (L-143).
- Con un CLI consentido, `hdp audit system` no certifica: AUD-03 queda «no verificable»
  (L-145). Es coherente con §13.5.

## OpenCode (2.4.3)

`opencode run --format json --archived [--auto] -m proveedor/modelo "<mensaje>"` emite un
evento JSON por línea: `step_start`, `text`, `tool_use`, `step_finish` y `error`. Cada
`step_finish` trae los tokens exactos de esa llamada (`input`, `output`, `reasoning` y
`cache.read`/`cache.write`), así que HDP los lee mientras llegan y puede detener el proceso
entre llamadas, como con Claude: se para después del paso en el que la siguiente llamada,
que lee al menos lo que leyó la última, pasaría del tope, y se cobra lo observado
(precisión `estimated`).

- `input` no incluye la caché: se suman lecturas y escrituras. Una llamada sin trabajo lee
  unos 15.400 tokens propios del CLI (`OPENCODE_CALL_OVERHEAD = 15.300`).
- El modelo se nombra en la configuración; el de OpenCode por defecto puede estar vetado
  por la cuenta y HDP no cambia ese ajuste.
- El modo agente no usa `--auto`: se le da, solo para esa ejecución, una tabla de permisos
  (`OPENCODE_CONFIG_CONTENT`, con `--standalone` porque el servicio de fondo conserva el
  entorno con el que arrancó) que permite leer y editar y niega shell, red y rutas externas
  (L-155). El que solo responde corre en un directorio vacío y sin edición.
- `reasoning` no está dentro de `output` (en cuatro pasos era mayor que él) y se suma (L-157).
- Corrida real: `hdp run` con `balanced` terminó y verificó con 134.500 tokens y 6 llamadas;
  con `economical` y tope de 102.000 se detuvo tras 5 llamadas, sin terminar.

## Antigravity (`agy` 1.5.22), los modelos Gemini

`agy -p "<mensaje>" --output-format stream-json [--model M] [--settings JSON]` emite un evento
por línea: `init`, `step_update` y `result`. Cada respuesta del modelo (`step_type:
agent_response`, estado `DONE`) trae su `usage` exacto; los pasos de herramienta no. HDP los
lee mientras llegan y, cuando el agente arranca una herramienta (habrá otra llamada, que lee
al menos lo que leyó la última), detiene el proceso si pasaría del tope y cobra lo observado.

- `input_tokens` no incluye la lectura de caché y `total_tokens` la deja fuera: HDP la suma.
  `thinking_tokens` está dentro de `output_tokens` y no se suma.
- Una llamada sin trabajo lee unos 10.650 tokens propios del CLI (`AGY_CALL_OVERHEAD =
  10.500`).
- `--settings` acepta, solo para esa ejecución, `permissions.deny`/`allow`. HDP niega
  `command(*)` y `read_url(*)` (y `write_file(*)` si la llamada solo responde). En su modo
  predeterminado `agy -p` sí ejecuta comandos de shell, y `--sandbox` no bastó: el agente
  puede pedir saltárselo y escribió fuera de la copia (L-159 sobre la búsqueda web).
- Corrida real: `hdp run` con `balanced` terminó y verificó con 260.595 tokens (cache read
  casi todo) y 13 llamadas.
