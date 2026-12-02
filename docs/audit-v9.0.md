# Auditoría de HDP v9.0

**Fecha:** 2026-12-02 · **Alcance:** los 12 MVP de la sección 23.2 de
`docs/design/HDP_v9.0_Master_Specification.md` · **Exigida por:** el Definition of Done del
MVP 12 («auditar todo el sistema antes de declarar v9.0 implementado»).

## Conclusión

**La v9.0 no se declara implementada por completo.**

Lo que sí se puede afirmar, con pruebas que lo respaldan:

- Los 12 MVP tienen su Definition of Done escrito como pruebas, y esas pruebas pasan.
- De los 92 entregables de la sección 23.2: **70 verificados**, **6 equivalentes locales**
  (el puerto existe y hay una implementación propia probada; el adaptador externo que nombra
  la especificación no), **16 parciales** y **0 pendientes**.
- Los invariantes del kernel K-01 a K-14 están cubiertos por pruebas, y 11 de ellos además por
  un control que se evalúa sobre una instalación real (`hdp audit system`).

Lo que impide declararla implementada:

1. **Ningún pipeline completo se ha ejecutado con un modelo real.** Solo hay dos
   comprobaciones reales con el Claude CLI: el *spike* del adaptador de un turno (MVP 1) y una
   corrección T2 con el adaptador agéntico (MVP 6), que gastó 24.549 tokens con 15.000
   autorizados (D-11). Aprendizaje, experimentos y benchmarks solo se han ejecutado con el
   proveedor determinista guionizado: prueban el mecanismo, no el beneficio (D-34, D-37).
2. **No existe un proveedor `strict` real.** El único proveedor real es el Claude CLI, que
   solo puede correr `monitored` (D-02). Todas las garantías estrictas de presupuesto están
   demostradas con el proveedor determinista.
3. **Los adaptadores externos que nombra la especificación no están.** Context7, GitHub/GitLab,
   Renovate, OpenRewrite, SkillOpt, endoflife.date contra el servicio real, verificadores de
   contratos (oasdiff, Buf, Pact), Sigstore/SLSA, plataformas de incidentes y telemetría. Cada
   uno tiene un equivalente local o queda declarado como no cubierto, y una decisión abierta.
4. **Hay entorno que esta máquina no tiene.** Docker está apagado: 3 pruebas del sandbox de
   contenedor se omiten y los plugins ejecutables solo se han probado por la vía de confianza
   explícita. No hay JDK ni Maven: los comandos del pack de Java se ejecutan contra un doble
   que no compila nada (D-21). Solo se ha probado en macOS (D-03).
5. **Las fuentes en línea no se han contactado desde la suite.** El modo por defecto es
   `offline`; OSV se comprobó en vivo una vez (MVP 4) con paquetes públicos, el resto se
   prueba con fixtures y respuestas simuladas.
6. **La instalación auditada no es certificable.** `hdp audit system` termina
   `not-certified` por defecto (ver abajo).

## Método

- Para cada entregable de la sección 23.2 se comprobó qué prueba ejercita su parte del
  Definition of Done y qué queda fuera; el detalle por entregable está en `docs/status.md`.
- `pnpm check` (`tsc --noEmit` sobre todas las áreas, incluidas sus pruebas, y Biome): sin
  errores.
- `pnpm test`: **785 pruebas, 782 pasan, 0 fallan, 3 omitidas** (las tres del sandbox de
  contenedor, porque el demonio de Docker no responde). Ninguna gasta tokens.
- `tests/architecture/boundaries.test.ts` hace cumplir la dirección de dependencias: `core`
  no importa nada de fuera, ningún módulo salvo `platform/harness-factory` conoce un
  adaptador concreto y el núcleo no nombra ningún lenguaje.
- `hdp audit system` sobre un workspace de prueba con tareas, experimentos y repeticiones.

Ninguna prueba se debilitó para pasar. Donde una prueba nueva encontró un defecto, se corrigió
el producto; las correcciones están al final de la sección de cada MVP en `docs/status.md`.

## Estado por MVP

| MVP | Verificado | Equivalente local | Parcial | Lo que queda fuera |
|---|---|---|---|---|
| 1 Trusted Resource Kernel | 7 | – | – | Proveedor real solo `monitored` (D-02) |
| 2 Engineering Foundation | 8 | – | – | Complejidad y duplicación solo como comandos del perfil; sandbox de contenedor sin ejecutar aquí |
| 3 Repository & System Intelligence | 8 | – | – | Grafo solo de relaciones declaradas, `package.json` y rutas OpenAPI; orígenes remotos sin probar (D-08) |
| 4 Technology Intelligence | 6 | – | 2 | Adaptador de Context7 (D-09); detección de uso de APIs deprecadas |
| 5 Context OS | 7 | – | 1 | Gestión de caché por proveedor |
| 6 Adaptive Runtime | 6 | – | 1 | Model Router sin datos de evaluación que lo ajusten |
| 7 Tool Intelligence | 8 | – | – | Servidor MCP no conectado al agente real (D-15) |
| 8 Cross-Repository Coordination | 6 | 2 | – | Host de código real y PR (D-16); entorno de integración con servicios (D-18) |
| 9 Extensible Platform | 7 | – | 1 | Pack de Java sin toolchain real (D-21); registry y firma de packs (D-23) |
| 10 Continuous Technology Lifecycle | 3 | 2 | 2 | Renovate y OpenRewrite (D-26); SBOM por artefacto y ambiente; firmas y procedencia (D-28) |
| 11 Self-Evolving Skills | 3 | 1 | 3 | SkillOpt (D-32); memoria no inyectada en tareas (L-110); sin variantes por modelo |
| 12 Meta-Harness | 1 | 1 | 6 | Benchmark de 300 tareas (D-38); adaptadores de incidentes (D-36); certificación (D-40) |
| **Total (92)** | **70** | **6** | **16** | |

## Invariantes del kernel

| Invariante | Control en `hdp audit system` | Pruebas |
|---|---|---|
| K-01 identidad, tarea y registro de toda acción | AUD-01, AUD-11 | `core/kernel`, `tests/e2e/cli.test.ts` |
| K-02 reserva previa bajo todos los límites | AUD-02, AUD-03 | `economics/budget/ledger.test.ts` (propiedades y procesos concurrentes), `tests/adversarial/admission.test.ts` |
| K-03 ledger común para hijos y concurrencia | AUD-02 | `economics/budget`, `tests/e2e/runs.test.ts` |
| K-04 un agente no cambia políticas, oráculos ni aprobaciones | AUD-05, AUD-15 | `tests/e2e/verify.test.ts`, `tests/e2e/runs.test.ts`, `tests/e2e/learning.test.ts` |
| K-05 verificación fallida u omitida impide el éxito | AUD-06, AUD-15 | `engineering/verification`, `tests/e2e/verify.test.ts` |
| K-06 evidencia ligada a contenido, política y entorno | AUD-06, AUD-07 | `tests/e2e/systems.test.ts`, `tests/e2e/coordination.test.ts`, `tests/e2e/extensions.test.ts` |
| K-07 acceso no implica transferencia ni aprendizaje | AUD-12 | `tests/e2e/tools.test.ts`, `tests/e2e/learning.test.ts` |
| K-08 ampliar alcance o presupuesto exige autorización | AUD-05, AUD-13 | `economics/budget/ledger.test.ts`, `core/kernel/kernel.test.ts`, `tests/e2e/cli.test.ts` |
| K-09 operaciones ambiguas quedan inciertas | AUD-04 | `tests/adversarial/admission.test.ts`, `tests/e2e/coordination.test.ts` |
| K-10 una extensión no elude los gateways | AUD-08, AUD-09 | `tests/e2e/tools.test.ts`, `tests/e2e/extensions.test.ts`, `tests/architecture/boundaries.test.ts` |
| K-11 no se afirma actualidad ni seguridad sin evidencia | – | `tests/e2e/technology.test.ts`, `tests/e2e/lifecycle.test.ts`, `benchmarks/technology` |
| K-12 sin atomicidad implícita entre repositorios | – | `tests/e2e/coordination.test.ts` |
| K-13 camino rápido de 0/1 repositorio | – | `tests/e2e/harness-tax.test.ts`, `tests/e2e/context.test.ts`, `benchmarks/scalability` |
| K-14 nada aprendido se promueve sin control independiente | AUD-05, AUD-10 | `tests/e2e/learning.test.ts`, `tests/e2e/meta-harness.test.ts`, `tests/adversarial/meta-harness.test.ts` |

K-11, K-12 y K-13 se comprueban con pruebas del producto y no con un control sobre el estado
de una instalación: no dejan un rastro que se pueda auditar después.

## Auditoría de una instalación

`hdp audit system` sobre un workspace por defecto (sin `harness.lock`, sandbox de proceso,
proveedor determinista), después de ejecutar tareas, un experimento y sus repeticiones:

```
NOT-CERTIFIED: 13 passed, 0 failed, 2 not verifiable
AUD-07  NOT-VERIFIABLE  there is no harness.lock: nothing is pinned
AUD-09  NOT-VERIFIABLE  checks run as a process of this user, with a clean environment
```

Con `hdp harness build`, AUD-07 pasa. AUD-09 solo pasa con `execution.sandbox.mode:
container` y Docker disponible, cosa que en esta máquina no se pudo ejercitar. Con un
proveedor `monitored` consentido (el Claude CLI), AUD-03 también queda `not-verifiable`. Es
decir: **con el proveedor real que el proyecto usa hoy, ninguna instalación es
certificable**, y eso es coherente con la especificación (§13.5), no un defecto de la
auditoría. Qué se exige para certificar es la decisión D-40.

Las pruebas adversariales (`tests/adversarial/meta-harness.test.ts`) escriben en el estado
por fuera de las reglas —una versión del harness marcada como instalada sin resultado, un
presupuesto por encima de su límite, una ampliación atribuida a un agente, una credencial en
el journal, un evento borrado— y la auditoría encuentra cada una. Límite conocido: el journal
no está firmado; una reescritura cuidadosa por quien es dueño del archivo no se detecta
(L-130).

## Lo que no se ha hecho y la especificación pide

| Tema | Estado | Decisión |
|---|---|---|
| Proveedor de inferencia `strict` real | No existe | D-02 |
| Pipeline con modelo real (aprendizaje, experimentos, benchmarks) | Nunca ejecutado | D-34, D-37 |
| Presupuestos por tier calibrados | Valores de partida de la especificación | D-04, D-11 |
| Publicar ramas y PR en un host de código | Host local | D-16 |
| Context7 | Puerto y fallback a tipos instalados | D-09 |
| Fuentes en línea (registry, OSV, endoflife.date) como modo normal | `offline` por defecto | D-10, D-27 |
| Renovate, OpenRewrite | Equivalentes propios | D-26 |
| SkillOpt; DSPy, GEPA, ACE | Optimizador propio; nada para el harness | D-32, D-41 |
| Firmas y procedencia (Sigstore, SLSA) | No se verifican; el informe lo dice | D-28 |
| Sandbox de contenedor como frontera exigida | Implementado, sin ejecutar aquí | D-06, D-13, D-22 |
| Toolchain de Java | Doble de pruebas | D-21 |
| Benchmark de eficiencia de 300 tareas | Suite semilla de 6 | D-38 |
| Incidentes y telemetría de producción | Importación desde archivo | D-36 |
| Separación de funciones en aprobaciones | Un solo usuario local | D-07, D-17, D-33, D-39 |
| Commits del trabajo de los MVP 2–12 | Sin confirmar en el árbol de trabajo | D-05 |

## Qué haría falta para declararla

En orden de lo que más cambia la conclusión:

1. Decidir el proveedor real y su modo (D-02) y ejecutar con él, al menos una vez y con un
   presupuesto acordado, el benchmark de eficiencia y un experimento (D-37).
2. Encender Docker e instalar un JDK para ejecutar las pruebas omitidas y el pack de Java de
   verdad (D-06, D-21).
3. Decidir qué adaptadores externos se integran y cuáles se dan por cubiertos con el
   equivalente local (D-09, D-16, D-26, D-32, D-36).
4. Decidir qué significa «certificado» (D-40) y si las aprobaciones exigen una segunda
   persona (D-07).
5. Revisar y confirmar en git el trabajo de los MVP 2–12 (D-05).
