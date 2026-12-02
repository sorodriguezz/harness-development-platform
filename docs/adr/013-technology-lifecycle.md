# ADR-013 — Ciclo de vida tecnológico continuo, sin auto-merge ni despliegue

**Estado:** aceptado para MVP 10 · **Fecha:** 2026-12-02 · **Especificación:** §15.2, §15.7–§15.9, §17.10, §23.2 (MVP 10), ADR-011, ADR-013

## Decisión

1. **Todo el mantenimiento es determinista.** Inventario, grafo, impacto de un advisory,
   estado de soporte, propuestas de actualización y lotes no llaman a ningún modelo. Cada
   repositorio de un lote es una tarea T0 con presupuesto 0.
2. **Un advisory se cruza con el grafo una vez.** `SharedDependencyGraph` sabe qué
   repositorios resuelven qué versión de cada paquete. `hdp security impact` no pregunta a
   ninguna fuente ni recorre repositorios con un agente; `hdp security system` pregunta una
   vez por cada versión distinta, no por cada uso.
3. **Tres respuestas, no dos.** Afectado, no afectado y desconocido (sin lockfile, o versión
   no comparable). Lo desconocido nunca se presenta como limpio, y los repositorios que la
   persona no puede leer se nombran en la respuesta.
4. **El SBOM declara hasta dónde llega.** CycloneDX 1.6 con propiedades de cobertura: es un
   inventario de código fuente, con aristas solo de cada repositorio a lo que declara. Sin
   fecha es idéntico byte a byte para el mismo contenido.
5. **El soporte es un hecho con fecha y fuente.** Una línea de versiones está soportada, en
   solo seguridad, en fin de vida o es desconocida. Desconocida no es soportada. La fuente
   por defecto es un archivo del workspace, de modo que responder no saca nada de la máquina;
   endoflife.date solo se consulta en línea y solo por productos mapeados en configuración.
6. **Una versión sin soporte se rechaza por política.** `requireSupportedVersions` es un
   control: el sistema puede apagarlo, un usuario o una sesión no, y una organización que lo
   exige prevalece. La regla de vulnerabilidades no es un interruptor.
7. **Una excepción es evidencia con dueño y final.** Acepta advisories nombrados en una
   versión exacta, con un motivo y una fecha (máximo `technology.exceptions.maxDays`). La
   admisión que se apoya en ella lo dice en su motivo, sigue marcada como `affected` y deja
   de ser válida cuando la excepción vence o se revoca. Un advisory nuevo no queda cubierto.
   Ningún agente puede aprobarla (`dependency.except`).
8. **Se propone lo que la política acepta, no lo más nuevo.** El destino es la versión que
   la selección de versiones admite con evidencia vigente (madurez, seguridad, canal). Si no
   hay ninguna, la propuesta dice qué falta. Un cambio de major es una migración aparte.
9. **Un lote empieza por un canario y no se expande si falla.** Canario configurado (o el
   primer repositorio), después olas. Un repositorio que no pasa bloquea las cohortes
   siguientes; fuera del canario una persona puede dejarlo fuera con un motivo. El canario no
   se puede omitir.
10. **El cambio se hace en una copia y lo juzga el motor.** Cada repositorio se clona en el
    directorio de estado, se edita la versión (y se aplica la receta, si la hay) y se
    verifica con su perfil de calidad aprobado, incluida la admisión de dependencias. El
    árbol del usuario no se toca hasta la entrega.
11. **La edición de versiones no adivina.** Se cambia el lockfile solo cuando el registry
    declara la integridad y las dependencias de la versión nueva son las mismas. En otro caso
    el repositorio falla con la acción sugerida; no se escribe un lockfile inventado.
12. **Las recetas son datos.** Reemplazos de texto declarados en YAML, sin código, limitados
    a rutas dentro del repositorio. Su digest queda en el lote: si la receta cambia después
    de planificar, el lote no la aplica.
13. **La evidencia caduca.** Antes de entregar se comprueba que cada rama sigue en el commit
    verificado y que el destino sigue admitido. Lo que ya no se sostiene queda `stale` y
    bloquea la entrega completa.
14. **Nada se fusiona ni se despliega.** `hdp upgrade deliver` aplica los parches verificados
    al árbol de trabajo, todos o ninguno, y se detiene: no hay commit, rama, push, merge ni
    despliegue. El resultado lo dice (`notDone`) y el evento registra `committed: false`.

## Alternativas descartadas

- **Un agente por repositorio para evaluar un advisory**: coste proporcional al número de
  repositorios para una pregunta que el lockfile responde exactamente.
- **Ejecutar el gestor de paquetes para regenerar el lockfile**: necesita red y ejecuta
  scripts de instalación; queda como decisión (D-29).
- **Actualizar todo lo desactualizado al tocar un repositorio**: una tarea local no dispara
  ninguna consulta tecnológica; mantener es un trabajo aparte, explícito y por paquete.
- **Excepciones sin fecha o por rango de versiones**: se convierten en permanentes.
- **Auto-merge de actualizaciones de parche verificadas**: contradice el default de
  seguridad de la especificación (ADR-013).

## Consecuencias y límites

- Renovate y OpenRewrite no están integrados; hay equivalentes propios, más limitados (D-26).
- No hay inventario por artefacto ni por ambiente, ni verificación de firmas o procedencia
  (L-92, L-94, D-28).
- pnpm, yarn y Gradle no se editan; una actualización que cambia dependencias transitivas
  necesita el gestor de paquetes (L-98, D-29).
- La entrega no usa el host de código: no crea ramas ni PR (D-31).

## Evidencia

`tests/e2e/lifecycle.test.ts` (34 casos), `technology/sbom/sbom.test.ts`,
`technology/shared-graph/graph.test.ts`, `technology/lifecycle/tracker.test.ts`,
`technology/supply-chain/supply-chain.test.ts`, `technology/upgrades/upgrades.test.ts`,
`systems/batch-changes/batch-changes.test.ts`, `adapters/lifecycle/lifecycle.test.ts`,
`adapters/languages/languages.test.ts` (edición de versiones) y `core/kernel/kernel.test.ts`
(acciones prohibidas a agentes).
