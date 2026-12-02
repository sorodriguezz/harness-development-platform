// Public surface of the extension API: what an author of a pack or a plugin builds against.
export {
  type AnalyzedFile,
  ARCHITECTURE_VERSION,
  EXTENSION_API_VERSION,
  EXTENSION_POINTS,
  type ExtensionMode,
  type ExtensionPoint,
  type ProfileDetector,
  type RepositoryAnalyzer,
  type SourceFile,
  type SymbolDraft,
  type TechnologyProvider,
} from '../../core/contracts/index.ts';
export {
  type AnalyzerCase,
  analyzerConformance,
  type ConformanceResult,
  profileDetectorConformance,
  technologyProviderConformance,
} from './conformance.ts';
export {
  analyzeResultSchema,
  describeResultSchema,
  PLUGGABLE_POINTS,
  PLUGIN_PROTOCOL,
  type PluginManifest,
  type PluginRequest,
  pluginManifestSchema,
  pluginResponseSchema,
} from './protocol.ts';
