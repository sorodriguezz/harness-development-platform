# ADR-009 — Herramientas por capacidad y Code Mode aislado

**Estado:** aceptado para MVP 7; nivel de aislamiento por decidir (D-13) · **Fecha:** 2026-12-01 · **Especificación:** §10, §12.3, ADR-009

## Decisión

1. **Un solo camino para toda llamada.** Persona, agente o programa: toda llamada pasa por el
   Tool Gateway, que autoriza (`tool.call` sobre `tool:<id>`, default-deny), valida la entrada
   contra el JSON Schema antes de que el proveedor la vea, aplica la cuota de la tarea,
   registra la intención si hay efecto externo y compacta la salida. Los adaptadores no
   autorizan nada.
2. **Conectar es un acto de un usuario.** HDP guarda la copia aprobada del manifiesto; editar
   el archivo después no cambia nada. Un agente no puede aprobar conexiones ni snippets (capa
   del kernel) y solo llama a lo que un usuario concedió a su tarea.
3. **El catálogo no viaja al modelo.** El agente recibe seis herramientas
   (`tools_search`, `tools_describe`, `tools_call`, `code_execute`, `artifacts_read`,
   `knowledge_search`). Buscar no lee schemas; describir lee uno; solo se compila el de la
   herramienta que se llama. La búsqueda de un agente solo lista lo que puede llamar.
4. **Lo que declara un proveedor es un dato.** Descripciones en una línea, sin autoridad. Los
   efectos de una tool MCP son `external` salvo que el usuario diga otra cosa. Un schema que
   HDP no puede hacer cumplir deja la tool sin poder llamarse, en vez de ignorar la regla.
5. **Code Mode no usa `vm` como frontera.** El programa corre en otro proceso Node con
   `--permission` (nada permitido), sin entorno, en un directorio vacío y sin generación de
   código desde cadenas; dentro, en un contexto donde solo existen `tools`, `callTool` y
   `console.log`, y solo cruzan cadenas. El programa no tiene credenciales ni autoridad: cada
   llamada es un mensaje al proceso padre, que la pasa por el gateway. Cuotas de tiempo,
   memoria, llamadas, concurrencia y tamaño; al excederlas no empieza ninguna llamada nueva y
   las que ya salieron terminan para que el journal sepa cómo acabó cada una.
6. **Los efectos externos se anotan antes.** Clave de idempotencia = tarea + tool + entrada +
   paso. Si la respuesta se pierde, la operación queda `uncertain`. Un reintento primero
   reconcilia: consulta declarada → se encontró (no se repite) o no existe (se ejecuta); sin
   consulta y sin idempotencia, HDP no adivina y lo resuelve una persona.

## Evidencia

`tests/e2e/tools.test.ts` (23 casos, incluido un servidor MCP con 1.000 tools, una API HTTP
local que pierde respuestas y una CLI), `execution/code-mode/code-mode.test.ts` (escapes y
cuotas), `execution/tools/tools.test.ts`, `adapters/mcp/client.test.ts`, `adapters/cli/provider.test.ts`.

## Límites

Node documenta que su modelo de permisos no protege frente a código malicioso: es defensa en
profundidad, no un sandbox (L-54). Un modo contenedor queda pendiente (M-18, D-13). Las
herramientas CLI corren como procesos del host (L-55).
