# Harness Development Platform (HDP)

Plataforma para construir y ejecutar harnesses de ingeniería de software sobre uno o varios
repositorios, gobernando contexto, tokens, permisos, contratos y evidencia.

La arquitectura objetivo está en [`docs/design/HDP_v9.0_Master_Specification.md`](docs/design/HDP_v9.0_Master_Specification.md).
Este repositorio la implementa por incrementos verticales.

## Estado

**MVP 1 — Trusted Resource Kernel** está implementado: una operación gobernada, con
identidad, límites, estado y presupuesto, sin acoplamiento a un repositorio.

| Capacidad                                                                   | Dónde                                        |
| --------------------------------------------------------------------------- | -------------------------------------------- |
| Autorización default-deny, grants y journal de auditoría append-only        | `core/kernel`, `core/policies`, `core/state` |
| Clasificación T0–T6, alcance R0–R5 y riesgo, independientes y sin modelo    | `economics/classification`                   |
| Workspace de 0, 1 o N repositorios con un mismo contrato; snapshots exactos | `systems/*`, `adapters/git`                  |
| Token ledger con reservas atómicas, incertidumbre, cuotas y recuperación    | `economics/budget`                           |
| Inference Gateway con admisión por _capability handshake_                   | `economics/inference-gateway`                |
| Proveedores: `native-governed` (determinista) y `claude-code` (Claude CLI)  | `adapters/`                                  |
| Baseline de consumo y prueba de harness tax 1→100 repositorios              | `benchmarks/baseline`, `tests/e2e`           |

Lo que **no** existe todavía: ejecución de agentes que modifiquen código, herramientas y
sandbox, grafo de sistema, contratos, change sets, Context OS, API y MCP server. Los MVP 2–12
están descritos en la sección 23 de la especificación.

## Requisitos

Node.js 26 o superior (ejecuta TypeScript directamente y trae SQLite), pnpm y git.
El Claude CLI solo hace falta para el proveedor `claude-code`.

```bash
pnpm install
pnpm check     # tipos + lint
pnpm test      # unitarias, arquitectura, adversariales y E2E (no gasta tokens)
```

## Uso

```bash
alias hdp="node $(pwd)/apps/cli/main.ts"

# Dentro de un repositorio suelto: no hace falta manifiesto
hdp init --access write
hdp task create "fix the off-by-one bug" --repo my-repo
hdp infer --task TASK-0001 --prompt "why does it fail?"
hdp budget show TASK-0001

# Varios repositorios
hdp workspace init --id scheduling
hdp repo add ./repos/core --access write
hdp repo add ./repos/bff                      # lectura por defecto
hdp task create "change the reservation contract" --write core --verify bff --max-tokens 60000
hdp workspace snapshot --task TASK-0001
hdp audit --task TASK-0001
```

`hdp --help` lista todos los comandos. Todos aceptan `--json`. Códigos de salida: `2` uso o
configuración, `3` autorización denegada, `4` presupuesto agotado o bloqueado, `5` error del
proveedor, `6` rechazado por gobierno, `7` cancelado, `8` conflicto.

El estado de ejecución vive fuera del workspace, en `~/.local/state/hdp/<workspace>/`
(`HDP_STATE_DIR` lo cambia), para que quede fuera del alcance de escritura de un agente.

## Modos de gobierno y uso de la suscripción de Claude

Por defecto `resources.enforcement` es `strict` y el proveedor es `native-governed`, que no
llama a ningún modelo: sirve para demostrar y probar las garantías sin coste.

El proveedor `claude-code` usa el Claude CLI con el login de tu suscripción. Es un agente
externo: HDP admite y contabiliza cada invocación, pero no puede controlar los turnos internos
del CLI, así que **solo corre en modo `monitored`** y requiere consentimiento explícito en
`harness.yaml`:

```yaml
apiVersion: hdp.io/v1
kind: Harness
agents:
  governance:
    monitoredConsent: [claude-code]
  models:
    claude-code: { default: haiku, effort: low }
```

```bash
hdp doctor                                   # muestra en qué modo se admite cada proveedor
hdp infer --task TASK-0001 --provider claude-code --prompt "..."
hdp eval run baseline --provider claude-code # mide consumo real (gasta suscripción)
```

En modo `monitored` el uso es el que reporta el proveedor y la reserva previa es una
estimación. Si el consumo real supera lo reservado queda registrado como incidente; nunca se
promete un techo estricto. Los detalles medidos están en [ADR-005](docs/adr/005-inference-providers.md).

## Garantías que hace cumplir el MVP 1

- Ninguna inferencia empieza sin una reserva aprobada contra todos los límites aplicables.
- T0 significa cero inferencias, incluida la clasificación.
- Un fallo o cancelación con uso desconocido deja la reserva como `uncertain`: no se libera.
- Los tokens de caché cuentan en el presupuesto bruto y nunca se cuentan dos veces.
- Registrar o descubrir un repositorio no concede acceso; escribir requiere un grant explícito.
- Un agente no puede concederse permisos, ampliar su presupuesto ni cambiar políticas.
- El consumo de una tarea local no depende de cuántos repositorios estén registrados.

Las decisiones de diseño están en [`docs/adr/`](docs/adr/).
