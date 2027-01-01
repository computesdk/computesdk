import { Sandbox as BeadSandbox, type E2B } from '@beadrun/sdk/sandbox';
// Load the shared dispatcher before the first timed create.
import 'undici';

export { BeadSandbox };
export type E2BSandbox = InstanceType<E2B['Sandbox']>;
export const sandboxFor = (domain = 'bead.run') => BeadSandbox.forBeadDomain(domain);
