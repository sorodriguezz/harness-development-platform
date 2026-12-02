import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import { parseHarnessConfig } from '../configuration/index.ts';
import { requireSecondPerson } from './separation.ts';

const configured = (separationOfDuties: Record<string, unknown>) =>
  parseHarnessConfig({ governance: { separationOfDuties } }).config;
const ANA = 'user:ana';
const BEA = 'user:bea';
const refused = (message: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === 'governance-rejected' && message.test(error.message);

describe('separation of duties', () => {
  it('asks for nothing unless the workspace does', () => {
    const { config } = parseHarnessConfig({});
    assert.deepEqual(config.governance.separationOfDuties, { decisions: [], deliveryFromRisk: 'low' });
    requireSecondPerson(config, 'delivery', ANA, [{ id: ANA, did: 'started the run' }]);
  });

  it('refuses the decision of whoever produced what is decided on, and says what they did', () => {
    const config = configured({ decisions: ['delivery', 'skill-promotion'] });
    assert.throws(
      () =>
        requireSecondPerson(config, 'delivery', ANA, [
          { id: ANA, did: 'created the task' },
          { id: ANA, did: 'started the run' },
        ]),
      refused(
        /approving the result of a run needs a second person: user:ana created the task and started the run/,
      ),
    );
    // One of the two is enough: it is still their own work.
    assert.throws(
      () =>
        requireSecondPerson(config, 'skill-promotion', BEA, [
          { id: ANA, did: 'had the candidate written' },
          { id: BEA, did: 'ran its evaluation' },
        ]),
      refused(/promoting a skill needs a second person: user:bea ran its evaluation$/),
    );
    // Somebody else decides; and a decision that was not listed is not separated.
    requireSecondPerson(config, 'delivery', BEA, [{ id: ANA, did: 'started the run' }]);
    requireSecondPerson(config, 'change-set', ANA, [{ id: ANA, did: 'created the change set' }]);
    // Whoever did it is not on record: nobody is taken for them.
    requireSecondPerson(config, 'delivery', ANA, [{ id: undefined, did: 'started the run' }]);
  });

  it('a delivery needs the second person from the risk the workspace says, and no lower', () => {
    const config = configured({ decisions: ['delivery'], deliveryFromRisk: 'high' });
    const own = [{ id: ANA, did: 'started the run' }];
    requireSecondPerson(config, 'delivery', ANA, own, { risk: 'medium' });
    for (const risk of ['high', 'critical'] as const)
      assert.throws(
        () => requireSecondPerson(config, 'delivery', ANA, own, { risk }),
        refused(/second person/),
      );
    // Other decisions have no risk to go by: the threshold is not theirs.
    assert.throws(
      () =>
        requireSecondPerson(
          configured({ decisions: ['harness-promotion'], deliveryFromRisk: 'critical' }),
          'harness-promotion',
          ANA,
          [{ id: ANA, did: 'measured it' }],
        ),
      refused(/promoting a change to the harness needs a second person/),
    );
  });

  it('an unknown decision is not a configuration', () => {
    assert.throws(() => configured({ decisions: ['everything'] }), HdpError);
  });
});
