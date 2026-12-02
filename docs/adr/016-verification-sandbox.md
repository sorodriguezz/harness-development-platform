# ADR-016 — Sandbox para ejecutar código candidato

**Estado:** aceptado; ampliado el 2026-12-02 (D-06, D-13, D-22) · **Fecha:** 2026-12-01 · **Especificación:** §9.3, ADR-009

## Decisión

Los builds y tests de un candidato son código no confiable. Se ejecutan siempre sobre una
copia desechable del candidato, nunca en el árbol del usuario, a través del puerto `Sandbox`.
Hay tres implementaciones y la evidencia registra con cuál se ejecutó cada check.

| Modo | Qué aísla | Qué no |
|---|---|---|
| `container` | Sin red, raíz de solo lectura, sin capabilities, usuario sin privilegios, límites de CPU, memoria y procesos; solo se monta la copia del candidato | Necesita una imagen local con el toolchain del proyecto |
| `os` | En macOS, el núcleo confina el proceso: sin red, escritura solo en la copia y en un `HOME` desechable, y el directorio del usuario y los temporales no se pueden leer | Solo macOS. Comparte núcleo y toolchain con el host; no limita CPU ni memoria |
| `process` | Entorno mínimo sin secretos del host, `HOME` propio, grupo de procesos, tiempo límite, salida acotada | No es una frontera de seguridad: el código puede leer el sistema de archivos y usar la red |

- **`execution.sandbox.mode: auto` es el valor por defecto**: contenedor si hay una imagen
  configurada y disponible; si no, el sandbox del sistema operativo; si no, proceso. Lo que
  se eligió lo dicen `hdp doctor` y la evidencia de cada check.
- HDP no descarga imágenes. Si el modo pedido es `container` u `os` y no está disponible, el
  check da `error`; un modo pedido explícitamente nunca se degrada en silencio.
- En modo `os`, `allowLoopback` deja a un check abrir puertos de la propia máquina (un
  servidor de pruebas) y `readable` añade lugares que puede leer (la caché de una
  herramienta de build).
- El mismo confinamiento se aplica a los programas de Code Mode y a los plugins
  ejecutables. Las herramientas CLI registradas por una persona siguen siendo procesos del
  host (D-13).
- El modo proceso no cuenta como aislamiento: `hdp audit system` deja AUD-09 «no
  verificable».

## Evidencia

`execution/sandbox/sandbox.test.ts` ejecuta el modo contenedor contra Docker real con una
imagen alpine ya presente en la máquina: comprueba que solo existe la interfaz de loopback,
que la raíz es de solo lectura, que no corre como root y que el contenedor muere al agotar
el tiempo.

`execution/sandbox/sandbox.test.ts` ejecuta además el modo `os` de verdad en macOS: sin
red, sin lectura del directorio del usuario y escritura solo en la copia. Code Mode y los
plugins confinados se prueban en `execution/code-mode/code-mode.test.ts`,
`platform/plugins/plugins.test.ts` y `tests/e2e/extensions.test.ts`.

## Pendiente

Las tres pruebas del modo contenedor se omiten cuando Docker no responde, como en esta
máquina. En Linux no hay modo `os`.
