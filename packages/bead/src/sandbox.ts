import { Sandbox as E2BSandbox } from 'e2b';
// Load the shared Undici instance at module load so the first request doesn't pay for the lazy import.
import 'undici';

export class BeadSandbox extends E2BSandbox {
  constructor(options: ConstructorParameters<typeof E2BSandbox>[0]) {
    const { domain, sandboxDomain } = options;
    // Shared hosts are served on node subdomains. The deployment domain uses per-sandbox hosts.
    const sharedHost = domain && sandboxDomain?.endsWith(`.${domain}`)
      && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(sandboxDomain)
      ? `https://sandbox.${sandboxDomain}`
      : undefined;
    super(sharedHost ? { ...options, sandboxUrl: sharedHost } : options);
  }

  // Signed file URLs can be used without the SDK's routing headers.
  private directFileUrl(signedUrl: string): string {
    const url = new URL(signedUrl);
    url.hostname = this.getHost(this.envdPort);
    return url.toString();
  }

  override async uploadUrl(...args: Parameters<E2BSandbox['uploadUrl']>): Promise<string> {
    return this.directFileUrl(await super.uploadUrl(...args));
  }

  override async downloadUrl(...args: Parameters<E2BSandbox['downloadUrl']>): Promise<string> {
    return this.directFileUrl(await super.downloadUrl(...args));
  }
}
