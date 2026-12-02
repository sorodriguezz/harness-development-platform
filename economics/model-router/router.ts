// Model Router (spec §13.6). It picks the model for a phase from configuration: by tier, with
// one pre-authorized escalation. There is no evaluation data yet to route on, so the choice
// is declarative and its reason is recorded; it does not claim to be the best model.

export interface RoutingConfig {
  /** Model per complexity tier, e.g. `{ T1: 'haiku', T3: 'sonnet' }`. */
  byTier: Record<string, string>;
  /** Model to try once after repeated failure. Its presence is the authorization to escalate. */
  escalation?: string | undefined;
}

export interface Route {
  model?: string;
  reason: string;
}

export function routeModel(config: RoutingConfig, input: { tier: number; escalated: boolean }): Route {
  if (input.escalated && config.escalation) {
    return { model: config.escalation, reason: 'escalated once after repeated failure, as configured' };
  }
  const model = config.byTier[`T${input.tier}`];
  return model
    ? { model, reason: `configured for T${input.tier}` }
    : { reason: 'no model configured for this tier: provider default' };
}
