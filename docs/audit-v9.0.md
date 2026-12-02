# Auditoría de HDP v9.0

**Fecha:** 2026-12-02, revisada el mismo día tras las decisiones delegadas · **Alcance:** los
12 MVP de la sección 23.2 de `docs/design/HDP_v9.0_Master_Specification.md` · **Exigida
por:** el Definition of Done del MVP 12 («auditar todo el sistema antes de declarar v9.0
implementado»).

## Conclusión

**La v9.0 no se declara implementada por completo.** Lo que falta ya no es construir: es
validarla con un modelo real a escala y en entornos que esta máquina no tiene.

Lo que sí se puede afirmar, con pruebas que lo respaldan:

- Los 12 MVP tienen su Definition of Done escrito como pruebas, y esas pruebas pasan.
- De los 92 entregables de la sección 23.2: **72 verificados**, **6 equivalentes locales**
  (el puerto existe y hay una implementación propia probada; el adaptador externo que nombra
  la especificación no), **14 parciales** y **0 pendientes**.
- Los invariantes del kernel K-01 a K-14 están cubiertos por pruebas, y 11 de ellos además por
  un control que se evalúa sobre una instalación real (`hdp audit system`).
- La inferencia real pasa por los CLI con suscripción, Claude y Codex, que es el uso para
  el que se construye HDP (D-02, ADR-018). El agente ya no gasta sin techo, y el presupuesto
  por defecto alcanza para que termine.
- El código candidato se ejecuta aislado por el sistema operativo en macOS, el journal es
  una cadena de hashes y una instalación con el proveedor determinista puede certificarse.

Lo que impide declararla implementada:

1. **Ningún pipeline completo se ha ejecutado con un modelo real.** Las comprobaciones reales
   son los *spikes* de cada adaptador y la misma corrección T2 ejecutada cinco veces: cuatro
   con el Claude CLI y una con el Codex CLI (tabla en ADR-018). Aprendizaje, experimentos y
   benchmarks solo se han ejecutado con el proveedor determinista guionizado: prueban el
   mecanismo, no el beneficio (D-37).
2. **Con un CLI no hay techo estricto, y no lo habrá.** Un CLI decide por dentro cuántas
   llamadas hace: HDP lo detiene entre turnos (Claude) o por estimación (Codex), y una
   invocación puede terminar algo por encima del límite (L-142). Por eso una instalación que
   usa un CLI no certifica (L-145). Es el uso previsto, y se declara tal cual.
3. **Los adaptadores externos que nombra la especificación no están.** Context7, GitHub/GitLab,
   Renovate, OpenRewrite, SkillOpt, endoflife.date contra el servicio real, verificadores de
   contratos (oasdiff, Buf, Pact), Sigstore/SLSA, plataformas de incidentes y telemetría. Se
   decidió mantener el equivalente local de cada uno y cuándo convendría cambiarlo
   (`docs/backlog.md`).
4. **Hay entorno que esta máquina no tiene.** Docker está apagado: 3 pruebas del sandbox de
   contenedor se omiten. No hay JDK ni Maven: los comandos del pack de Java se ejecutan contra
   un doble que no compila nada (D-21). Solo se ha probado en macOS (D-03).
5. **Las fuentes en línea no se han contactado desde la suite.** El modo por defecto es
   `offline`; OSV se comprobó en vivo una vez (MVP 4) con paquetes públicos, el resto se
   prueba con fixtures y respuestas simuladas (D-10).

## Método

- Para cada entregable de la sección 23.2 se comprobó qué prueba ejercita su parte del
  Definition of Done y qué queda fuera; el detalle por entregable está en `docs/status.md`.
- `pnpm check` (`tsc --noEmit` sobre todas las áreas, incluidas sus pruebas, y Biome): sin
  errores.
- `pnpm test`: **905 pruebas, 902 pasan, 0 fallan, 3 omitidas** (las tres del sandbox de
  contenedor, porque el demonio de Docker no responde). Ninguna gasta tokens ni usa la red.
- `tests/architecture/boundaries.test.ts` hace cumplir la dirección de dependencias: `core`
  no importa nada de fuera, ningún módulo salvo `platform/harness-factory` conoce un
  adaptador concreto y el núcleo no nombra ningún lenguaje.
- `hdp audit system` sobre un workspace de prueba con tareas, experimentos y repeticiones.

Ninguna prueba se debilitó para pasar. Donde una prueba nueva encontró un defecto, se corrigió
el producto; las correcciones están al final de la sección de cada MVP en `docs/status.md`.

## Estado por MVP

| MVP | Verificado | Equivalente local | Parcial | Lo que queda fuera |
|---|---|---|---|---|
| 1 Trusted Resource Kernel | 7 | – | – | Los proveedores reales son CLI: solo `monitored` (D-02) |
| 2 Engineering Foundation | 8 | – | – | Complejidad y duplicación solo como comandos del perfil; sandbox de contenedor sin ejecutar aquí (el del sistema operativo sí) |
| 3 Repository & System Intelligence | 8 | – | – | Grafo solo de relaciones declaradas, `package.json` y rutas OpenAPI; orígenes remotos sin probar (D-08) |
| 4 Technology Intelligence | 6 | – | 2 | Adaptador de Context7 (D-09); detección de uso de APIs deprecadas |
| 5 Context OS | 7 | – | 1 | Gestión de caché por proveedor |
| 6 Adaptive Runtime | 6 | – | 1 | Model Router sin datos de evaluación que lo ajusten |
| 7 Tool Intelligence | 8 | – | – | Servidor MCP no conectado al agente real (D-15) |
| 8 Cross-Repository Coordination | 6 | 2 | – | Host de código real y PR (D-16); entorno de integración con servicios (D-18) |
| 9 Extensible Platform | 7 | – | 1 | Pack de Java sin toolchain real (D-21); registry y firma de packs (D-23) |
| 10 Continuous Technology Lifecycle | 3 | 2 | 2 | Renovate y OpenRewrite (D-26); SBOM por artefacto y ambiente; firmas y procedencia (D-28) |
| 11 Self-Evolving Skills | 4 | 1 | 2 | SkillOpt (D-32); sin variantes por modelo; experiencias de varios repositorios sin ejercitar de extremo a extremo |
| 12 Meta-Harness | 2 | 1 | 5 | Benchmark de 300 tareas (D-38); adaptadores de incidentes (D-36); nada medido con un modelo real (D-37) |
| **Total (92)** | **72** | **6** | **14** | |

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

`hdp audit system` sobre un workspace por defecto en macOS (proveedor determinista, sandbox
del sistema operativo elegido por `auto`):

```
hdp audit system                             NOT-CERTIFIED: 13 passed, 0 failed, 2 not verifiable
  AUD-07  NOT-VERIFIABLE  there is no harness.lock: nothing is pinned
  AUD-11  NOT-VERIFIABLE  there is no copy or anchor to compare with
hdp harness build && hdp audit system        NOT-CERTIFIED: 14 passed, 0 failed, 1 not verifiable
hdp maintenance backup && hdp audit system   CERTIFIED: 15 passed, 0 failed, 0 not verifiable
```

Certificar exige que los 15 controles pasen (D-40, ADR-019). No certifica:

- una instalación con un CLI consentido (Claude o Codex), que es el uso previsto: AUD-03
  queda «no verificable», porque su consumo se conoce después y no se limita antes de cada
  llamada. Es coherente con la especificación (§13.5), no un defecto de la auditoría;
- una instalación sin sandbox del sistema operativo ni contenedor: AUD-09 queda «no
  verificable».

Certificar dice que el estado es coherente con los invariantes del kernel. No dice que el
código producido sea correcto ni que HDP ahorre tokens: eso lo miden los benchmarks, que no
se han ejecutado con un modelo real.

Las pruebas adversariales (`tests/adversarial/meta-harness.test.ts`) escriben en el estado
por fuera de las reglas —una versión del harness marcada como instalada sin resultado, un
presupuesto por encima de su límite, una ampliación atribuida a un agente, una credencial en
el journal, un evento borrado, un journal reescrito desde un evento en adelante— y la
auditoría encuentra cada una. Límite conocido: quien puede reescribir el journal entero y
también todas las copias y anclas no se detecta; por eso un ancla debe guardarse fuera de la
máquina.

## Lo que no se ha hecho y la especificación pide

| Tema | Estado | Decisión |
|---|---|---|
| Proveedor de inferencia `strict` real | No hay ni se busca: la inferencia real va por CLI con suscripción, que solo corren `monitored` | D-02, D-44 |
| Pipeline con modelo real (aprendizaje, experimentos, benchmarks) | Nunca ejecutado; el mecanismo de repeticiones y ruido está listo | D-34, D-37 |
| Presupuestos por tier calibrados | Valores de la especificación para el trabajo, más lo que cada llamada del CLI relee (medido). Se pueden medir con un experimento | D-04, D-11 |
| Publicar ramas y PR en un host de código | Host local | D-16 |
| Context7 | Puerto y documentación desde el paquete instalado | D-09 |
| Fuentes en línea (registry, OSV, endoflife.date) como modo normal | `offline` por defecto | D-10, D-27 |
| Renovate, OpenRewrite | Equivalentes propios | D-26 |
| SkillOpt; DSPy, GEPA, ACE | Optimizador propio; nada para el harness | D-32, D-41 |
| Firmas y procedencia (Sigstore, SLSA) | No se verifican; el informe lo dice | D-28 |
| Sandbox de contenedor | Implementado, sin ejecutar aquí; en macOS aísla el sistema operativo | D-06, D-13, D-22 |
| Toolchain de Java | Doble de pruebas | D-21 |
| Benchmark de eficiencia de 300 tareas | Suite semilla de 6 | D-38 |
| Incidentes y telemetría de producción | Importación desde archivo | D-36 |
| Separación de funciones en aprobaciones | Opcional, con identidad afirmada y no autenticada; no cubre excepciones de seguridad | D-07, D-17, D-30, D-33, D-39 |

## Qué haría falta para declararla

En orden de lo que más cambia la conclusión. Todo requiere una acción del responsable:

1. Autorizar un gasto de suscripción y ejecutar con un CLI real el benchmark de eficiencia y
   un experimento con 3 o más repeticiones por escenario (D-37).
2. Instalar un JDK para ejecutar el pack de Java de verdad, y encender Docker para las tres
   pruebas omitidas (D-21, D-06).
3. Probar en Linux (D-03).
4. Decidir, cuando haya un equipo y un host de código, qué adaptadores externos se integran
   (D-16, D-36) y si hace falta identidad autenticada para la separación de funciones.
