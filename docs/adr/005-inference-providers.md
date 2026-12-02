# ADR-005 — Proveedores de inferencia: `native-governed` estricto y Claude CLI monitorizado

**Estado:** aceptado para MVP 1 · **Fecha:** 2026-12-01 · **Especificación:** §13.4, §13.5, ECO-008

## Contexto

La especificación reserva el modo `strict` para adaptadores cuya admisión, entrada, salida y
uso se pueden controlar por inferencia, y trata cualquier CLI como agente externo. El usuario
decidió que la inferencia real use su suscripción de Claude a través del Claude CLI, sin clave
de API.

## Decisión

| Proveedor | Qué es | Modo |
|---|---|---|
| `native-governed` | Proveedor local determinista; no llama a ningún modelo | `strict` |
| `claude-code` | Claude CLI reducido a inferencia sin herramientas, con el login de la suscripción | `monitored`, solo con consentimiento en `agents.governance.monitoredConsent` |

- El Gateway decide el modo por *capability handshake*. Bajo `enforcement: strict`, un
  adaptador al que le falta alguna capacidad se rechaza salvo consentimiento explícito.
- El adaptador `claude-code` invoca:
  `claude -p --output-format json --system-prompt … --tools "" --strict-mcp-config --safe-mode --disable-slash-commands --no-session-persistence --permission-prompts none --model … --effort …`
  en un directorio temporal vacío, con `CLAUDE_CODE_MAX_OUTPUT_TOKENS` igual al máximo pedido.
- No se usa `--bare`: obliga a `ANTHROPIC_API_KEY` e ignora el login. Las variables de clave
  de API no se reenvían al proceso.
- No se usa `--json-schema`: añade un turno. La salida estructurada se pide en el prompt y se
  valida en HDP.

## Evidencia medida (Claude Code 2.1.333, modelo haiku, 2026-12-01)

| Prueba | Resultado |
|---|---|
| Llamada mínima | 1 turno; 2 tokens de entrada + 656 de escritura en caché; 4 de salida. El CLI añade unos 650 tokens propios |
| Con `--json-schema` | 2 turnos; 1.165 tokens de caché; 52 de salida |
| Tope de salida de 40 con respuesta larga | 4 turnos, 160 tokens de salida, `is_error: true`, código de salida 1 |
| Modelo inexistente | `is_error: true`, estado 404, uso cero, `modelUsage` vacío |
| Baseline, escenario mínimo | 625 tokens |
| Baseline, razonamiento corto | 807 tokens, 1 turno |
| Baseline, clasificación con tope de 200 | 3.891 tokens en 3 turnos: superó la reserva |
| Mismo prompt de clasificación, repetido | 1 turno; tokens de *thinking* entre 0 y 101 según la ejecución |

Los resultados saneados están en `adapters/agents/claude-code/fixtures/` y se usan como
pruebas de contrato del parser.

## Capacidades declaradas por `claude-code`

| Capacidad | Nivel | Motivo |
|---|---|---|
| `usageReporting` | full | El resultado trae el uso agregado de la invocación |
| `preInferenceControl` | none | Una invocación puede ejecutar varios turnos; HDP admite la invocación, no cada turno |
| `outputLimit` | partial | El tope aplica por turno, *thinking* incluido, y el CLI reintenta un turno truncado |
| `contextControl` | partial | Unos 650 tokens de entrada añadidos por el CLI |
| `cancellation` | partial | Se mata el proceso; lo ya consumido no se reporta |
| `tokenCounting` | estimated | Sin clave de API no hay tokenizer del proveedor |
| `providerStateManagement` | full | `--no-session-persistence` |

## Consecuencias

- Con `claude-code` la reserva previa es una estimación con margen más 700 tokens fijos. Si
  el uso real la supera se registra `budget.overrun`; el presupuesto se bloquea solo cuando
  se excede el límite de la tarea. El ledger siempre carga el uso reportado.
- Una invocación fallida que consumió tokens se liquida con lo que reportó. Una salida que no
  se puede interpretar deja la reserva como `uncertain`; nunca se lee como cero.
- `effort` es `low` por defecto en el adaptador para que las llamadas pequeñas sean
  predecibles; se cambia en `agents.models.claude-code.effort`.
- `total_cost_usd` bajo suscripción es un equivalente a precio de lista, no un importe
  facturado. La unidad de gobierno son los tokens.
- Para `strict` con inferencia real hace falta un adaptador de API o un modelo local. El
  puerto `ModelProvider` lo admite sin cambios en el kernel.
- Estas mediciones dependen de la versión del CLI. Si cambia el formato del resultado, el
  parser lo rechaza (`format-changed`) y hay que repetir el spike.

## Ampliación (2026-12-02)

Los CLI con suscripción son el camino de la inferencia real: además del Claude CLI hay un
adaptador del Codex CLI, el agente se detiene donde termina el presupuesto y el presupuesto
de una tarea permite lo que cada llamada del CLI relee. Ver ADR-018.

