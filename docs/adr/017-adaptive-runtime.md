# ADR-017 — Runtime adaptativo: candidato aislado, parada por evidencia

**Estado:** aceptado para MVP 6 · **Fecha:** 2026-12-01 · **Especificación:** §9.1, §13.6, ADR-005, ADR-013

## Decisión

1. **El candidato vive fuera del árbol del usuario.** Cada run clona los repositorios de su
   alcance en el commit de referencia de la especificación, bajo el directorio de estado. El
   agente escribe ahí, la verificación corre ahí, y el resultado es un parche. `hdp apply` es
   el único paso que toca el árbol de trabajo, no hace commit, y verifica de nuevo en destino.
2. **Dos clases de agente, un mismo control de alcance.** Un agente de *protocolo* devuelve
   archivos completos en texto y HDP los escribe tras validar cada ruta. Un agente de
   *workspace* (`claude-code-agent`) edita por su cuenta en la copia; al terminar, HDP
   compara el árbol y revierte lo que quede fuera de alcance. En ambos casos se rechaza:
   archivo de aceptación protegido, configuración del harness, ruta fuera de `allowedPaths`,
   ruta que sale del repositorio y repositorio sin permiso de escritura.
3. **La estrategia sale de la clasificación, no del agente.** T0 determinista: cero
   inferencias. Tarea localizada: directa, sin plan. Plan solo desde `planFromTier` o para
   features; el plan se valida (repositorios dentro del alcance, criterios existentes,
   dependencias sin ciclos) antes de ejecutar nada.
4. **Se continúa solo con evidencia de progreso.** Tras cada intento decide el motor de
   verificación. El controlador bloquea por: verificador no disponible, intento sin cambios,
   vuelta a un candidato anterior, mismo fallo repetido, límite de reparaciones y presupuesto
   agotado. La única escalada es a un modelo fijado en `agents.routing.escalation`, una vez.
5. **El estado es durable.** Cada transición se guarda con revisión (CAS) y un lease por
   proceso. Otro proceso puede reanudar; la inferencia en vuelo queda `uncertain` en el ledger.
6. **La aprobación va al final y está ligada al contenido.** Se pide solo si el riesgo lo
   exige y después de verificar; guarda los digests verificados y se niega si la copia cambió.

## Evidencia

`tests/e2e/runs.test.ts` (23 casos) y `execution/runtime/runtime.test.ts`. Una ejecución real
con el Claude CLI 2.1.334 sobre `fixtures/scheduling` terminó verificada, aprobada y aplicada.

## Consecuencias y pendientes

- El agente real superó el presupuesto de su tier (L-45, D-11): `monitored` no acota.
- El alcance es por rutas; un cambio innecesario dentro de una ruta permitida pasa (L-46).
- Los candidatos de agentes se verifican con el sandbox configurado; por defecto `process`,
  que no es frontera de seguridad (D-06).
