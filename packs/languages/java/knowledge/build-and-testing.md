# Build and testing

## Maven

`mvn -B test` compiles and runs unit tests through Surefire; `verify` also runs integration
tests through Failsafe (`*IT` classes). The wrapper (`./mvnw`) pins the Maven version and is
preferred when the project has it. Dependency versions may be managed by a parent or an
imported BOM: a dependency without a `<version>` is not unversioned.

## Gradle

`./gradlew test` runs the tests of every project in the build. Dependency locking
(`gradle.lockfile`) records the exact versions resolved; without it only declarations are
known.

## Tools

- JUnit 5 for tests; jqwik for properties; Mockito where a collaborator must be replaced.
- JaCoCo for coverage; PIT for mutation testing.
- ArchUnit for architecture rules expressed as tests.
- Checkstyle, PMD and SpotBugs for static analysis.
- Testcontainers for integration tests against real services.
- OpenRewrite for mechanical migrations between versions.
