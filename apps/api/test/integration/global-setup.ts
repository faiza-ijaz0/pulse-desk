import { createPrismaClient } from '@pulsedesk/db';
import { prepareRuntimeRole, resetTestDatabase } from '@pulsedesk/db/testing';
import { systemClock } from '../../src/lib/clock.ts';
import { createLogger } from '../../src/lib/logger.ts';
import { createSlaPauseGateRepository } from '../../src/modules/sla/sla-pause-gate.repository.ts';
import { createSlaPauseGateService } from '../../src/modules/sla/sla-pause-gate.service.ts';

export default async function setup(): Promise<void> {
  const url = resetTestDatabase();

  // As the owner, like the deploy step that activates it in production.
  // A freshly migrated database starts with the SLA pause gate DORMANT (M9). The suites assume
  // the M8 behaviour (pausing in effect), so activate it once, on the empty database, through
  // the same service the API uses. Gate tests that need DORMANT switch it and restore ACTIVE.
  const db = createPrismaClient({ connectionString: url, tenantGuard: true });
  try {
    const gate = createSlaPauseGateService({
      repository: createSlaPauseGateRepository(db),
      clock: systemClock,
      logger: createLogger({ level: 'silent', version: 'test' }),
    });
    const outcome = await gate.activate();
    if (outcome.kind !== 'activated') {
      throw new Error(`Could not activate the SLA pause gate: ${JSON.stringify(outcome)}`);
    }
  } finally {
    await db.$disconnect();
  }

  // After the reset (it recreates the tables), so the runtime role's grants cover them.
  await prepareRuntimeRole();
}
