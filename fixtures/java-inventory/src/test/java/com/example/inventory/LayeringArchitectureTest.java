package com.example.inventory;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;

import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;

@AnalyzeClasses(packages = "com.example.inventory")
class LayeringArchitectureTest {

  @ArchTest
  static final ArchRule domainDoesNotSerialize =
      noClasses().that().haveSimpleNameStartingWith("Stock")
          .should().dependOnClassesThat().resideInAPackage("com.fasterxml..");
}
