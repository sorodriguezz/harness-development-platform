# ADR-018 — Un proveedor estricto sobre la API, y un agente externo acotado turno a turno

**Estado:** aceptado · **Fecha:** 2026-12-02 · **Especificación:** §13.4, §13.5, ECO-007, ECO-008 · **Decisiones:** D-02, D-11, D-34

## Contexto

El único proveedor real era el Claude CLI, que solo puede correr `monitored`: HDP admitía
la invocación y conocía el consumo al final. En la ejecución real del MVP 6 una corrección
de una línea gastó 24.549 tokens con 15.000 autorizados.

## Decisión

1. **Proveedor `anthropic-api`, `strict`.** Habla con la API de mensajes mediante `fetch`.
   Cuenta la entrada con el servicio antes de reservar (`/v1/messages/count_tokens`), limita
   la salida con `max_tokens` y liquida con el uso que devuelve la respuesta.
   - Sin SDK: añadir una dependencia requiere autorización, y el SDK reintenta por su cuenta.
     Un reintento es una inferencia que nadie admitió; aquí un error es un error y decide
     quien llamó.
   - Sin cambio automático de modelo ni de proveedor.
   - La clave se lee de `ANTHROPIC_API_KEY` al llamar y no se guarda en el estado.
2. **Cada proveedor declara dónde corre** (`location: local | external`). El optimizador de
   skills no envía experiencias a un proveedor externo salvo
   `skills.optimization.allowExternalModel: true`.
3. **El agente externo se lee turno a turno.** `claude-code-agent` se ejecuta con
   `stream-json`. El gateway le pasa un techo para la llamada: lo reservado más lo que queda
   libre en todos los límites, sin tocar la reserva de finalización. Cuando la suma de los
   turnos lo alcanza, el adaptador mata el proceso, el uso visto se liquida y el run queda
   `blocked` con `budget-exhausted`. Sigue siendo `monitored`: el turno en curso no se puede
   cortar por dentro.

## Evidencia

- `adapters/models/anthropic-api/` contra `tests/support/fake-anthropic-api.ts`, un servidor
  HTTP local que imita la API. **Nunca se ha ejecutado contra el servicio real**: no hay
  clave en esta máquina.
- `economics/inference-gateway/gateway.test.ts`: techo de 850 con reserva del 15 %, 900
  cobrados, la llamada siguiente rechazada.
- Dos ejecuciones reales con el Claude CLI 2.1.334 (corrección T2 en `fixtures/scheduling`):

  | Autorizado | Resultado | Turnos | Tokens |
  |---|---|---|---|
  | 15.000 | detenido, `budget-exhausted` | 2 | 12.901 |
  | 40.000 | terminado y verificado | 4 | 22.052 |

## Consecuencias

- El presupuesto por defecto de T2 (15.000) no alcanza para que el agente del CLI termine
  una corrección pequeña: cada turno cuesta unos 6.000 tokens antes de hacer nada. Los
  valores por defecto no se cambian con dos mediciones; se configura `tasks.tiers`.
- El exceso posible es el del turno en curso (151 tokens sobre el techo de la llamada en la
  ejecución real). La reserva de finalización lo absorbe salvo un turno enorme.
- Con un proveedor `monitored` consentido, `hdp audit system` no certifica (AUD-03).
