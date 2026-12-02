# ADR-020 — Separación de funciones opcional, con identidad afirmada

**Estado:** aceptado · **Fecha:** 2026-12-02 · **Especificación:** §2.2, K-04, K-14 · **Decisiones:** D-07, D-17, D-30, D-33, D-39

## Decisión

1. **Cuatro decisiones pueden exigir una segunda persona**, por configuración:

   ```yaml
   governance:
     separationOfDuties:
       decisions: [delivery, change-set, skill-promotion, harness-promotion]
       deliveryFromRisk: medium   # delivery solo se exige desde este riesgo
   ```

   | Decisión | No puede decidir quien… |
   |---|---|
   | `delivery` (`hdp approve`) | creó la tarea o lanzó el run |
   | `change-set` | creó el change set |
   | `skill-promotion` | mandó escribir el candidato o lo evaluó |
   | `harness-promotion` | escribió el candidato o lo midió |

2. **Apagada por defecto.** HDP corre en la máquina de una persona; exigir una segunda
   bloquearía todo. Una capa inferior (repositorio, usuario, sesión) solo puede añadir
   decisiones y bajar el riesgo desde el que aplica, nunca quitarlas.
3. **La regla vive en los casos de uso** (`platform/harness-factory/separation.ts`), no en el
   CLI, y un agente sigue sin poder aprobar ni promover (K-04), con o sin esta opción.

## Lo que no es

- **La identidad no se autentica.** Es la cuenta del sistema operativo con la que corre el
  proceso (`user:<cuenta>`). Sirve contra el descuido —aprobar lo propio sin que nadie más
  mire—, no contra alguien que cambia de cuenta o edita el estado. Una garantía fuerte
  necesita un servicio con autenticación, que HDP no tiene.
- **Las excepciones de seguridad no están incluidas** (D-30). Hoy una excepción se crea ya
  aprobada; exigir otra persona requiere un flujo de solicitud y aprobación que no existe.
- No hay aprobación por dueño de repositorio (CODEOWNERS): no hay resolución de dueños.

## Evidencia

`platform/harness-factory/separation.test.ts`, y casos de extremo a extremo en
`tests/e2e/runs.test.ts` y `tests/e2e/learning.test.ts`, donde una segunda identidad sí
puede decidir.
