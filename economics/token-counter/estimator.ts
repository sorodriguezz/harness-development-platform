// Input estimation before a reservation (spec §13.4, step 1). When the provider can count
// exactly, its count is used. Otherwise a conservative heuristic is used and labelled as an
// estimate: an approximate estimator is never presented as a guaranteed bound.
import type { ModelProvider, ProviderRequest } from '../../core/contracts/index.ts';

export interface EstimationConfig {
  charsPerToken: number;
  marginPercent: number;
}

export interface InputEstimate {
  estimatedInputTokens: number;
  /** Amount to reserve for input. Equals the estimate only when counting is exact. */
  upperBound: number;
  precision: 'exact' | 'estimated';
}

export async function estimateInput(
  provider: ModelProvider,
  request: ProviderRequest,
  config: EstimationConfig,
): Promise<InputEstimate> {
  const capabilities = provider.capabilities();
  if (capabilities.tokenCounting === 'exact' && provider.countInputTokens) {
    const exact = (await provider.countInputTokens(request)) + capabilities.fixedOverheadTokens;
    return { estimatedInputTokens: exact, upperBound: exact, precision: 'exact' };
  }
  const chars = (request.system?.length ?? 0) + request.prompt.length;
  const content = Math.ceil(chars / config.charsPerToken);
  const estimated = content + capabilities.fixedOverheadTokens;
  const upperBound = Math.ceil(content * (1 + config.marginPercent / 100)) + capabilities.fixedOverheadTokens;
  return { estimatedInputTokens: estimated, upperBound, precision: 'estimated' };
}
