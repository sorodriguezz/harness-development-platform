# ADR-016 — Sandbox para ejecutar código candidato

**Estado:** aceptado para MVP 2; nivel de aislamiento exigido por decidir (D-06) · **Fecha:** 2026-12-01 · **Especificación:** §9.3, ADR-009

## Decisión

Los builds y tests de un candidato son código no confiable. Se ejecutan siempre sobre una
copia desechable del candidato, nunca en el árbol del usuario, a través del puerto `Sandbox`.
Hay dos implementaciones y la evidencia registra con cuál se ejecutó cada check.

| Modo | Qué aísla | Qué no |
|---|---|---|
| `process` (por defecto) | Entorno mínimo sin secretos del host, `HOME` propio, grupo de procesos, tiempo límite, salida acotada | No es una frontera de seguridad: el código puede leer el sistema de archivos y usar la red |
| `container` | Sin red, raíz de solo lectura, sin capabilities, usuario sin privilegios, límites de CPU, memoria y procesos; solo se monta la copia del candidato | Necesita una imagen local con el toolchain del proyecto |

- HDP no descarga imágenes. Si el modo es `container` y la imagen no está, el check da
  `error`; nunca se degrada en silencio a `process`.
- Se configura en `harness.yaml`: `execution.sandbox.mode` e `image`.

## Evidencia

`execution/sandbox/sandbox.test.ts` ejecuta el modo contenedor contra Docker real con una
imagen alpine ya presente en la máquina: comprueba que solo existe la interfaz de loopback,
que la raíz es de solo lectura, que no corre como root y que el contenedor muere al agotar
el tiempo.

## Pendiente

Decidir si los candidatos producidos por agentes (MVP 6) exigen `container`, y con qué
imagen. Mientras tanto el modo por defecto es `process`.
