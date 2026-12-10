import { prepareRuntimeRole, resetTestDatabase } from '../src/testing.ts';

export default async function setup(): Promise<void> {
  resetTestDatabase();
  await prepareRuntimeRole();
}
