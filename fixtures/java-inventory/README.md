# java-inventory

Proyecto Maven mínimo usado por las pruebas del MVP 9 para recorrer con un repositorio Java
los mismos contratos que recorre uno TypeScript: símbolos, inventario de dependencias,
propuesta de perfil de calidad, políticas, skills y contexto.

Las pruebas no compilan ni ejecutan este código con una JVM: el equipo donde se desarrolló HDP
no tiene JDK ni Maven. Donde una prueba necesita que los checks del perfil se ejecuten, usa el
doble `tests/support/fake-jvm-toolchain/mvn`, que solo comprueba una propiedad textual y lo
dice en su nombre. Ver `docs/backlog.md`.
