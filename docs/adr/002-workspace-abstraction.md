# ADR-002 — Workspace de 0, 1 o N repositorios como abstracción inicial

**Estado:** aceptado · **Fecha:** 2026-12-01 · **Especificación:** §16, K-13

## Decisión

Todo caso de uso recibe un `ResolvedWorkspace`, nunca un repositorio. Se resuelve de tres
formas con el mismo contrato:

| Modo | Cuándo | Coste |
|---|---|---|
| `empty` | El directorio no está en un repositorio | Ninguno; tareas R0 |
| `single` | Repositorio suelto sin `workspace.yaml` | Workspace inferido en memoria, sin archivos |
| `manifest` | Existe `workspace.yaml` | Se sincroniza al estado solo cuando el manifiesto cambia |

- Repositorio, componente y sistema son entidades separadas con relaciones muchos a muchos.
- La identidad de un repositorio no depende de su ruta ni de su rama: remoto normalizado y,
  si no hay, commit raíz.
- Ciclo de vida del contenido (`registered`, `indexed`, `materialized`), acceso (grants) y
  evidencia son ejes independientes. Registrar o descubrir no concede nada.
- El estado de ejecución vive fuera del árbol del workspace (`~/.local/state/hdp/<id>/`).

## Consecuencias

- Los forks comparten identidad con su origen cuando no tienen remoto propio. Dentro de un
  workspace la clave es el `id` del manifiesto, así que no hay colisión.
- En modo `single` el workspace se deriva de la identidad del repositorio, así que dos clones
  locales del mismo repositorio comparten estado (tareas, presupuestos y journal).
- `graphHash` del snapshot es el digest del grafo vacío hasta que exista el grafo (MVP 3).
