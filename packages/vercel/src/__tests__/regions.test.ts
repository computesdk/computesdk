import { describe, expect, it } from 'vitest';
import type { RegionManager } from 'computesdk';
import { vercel } from '../index';

describe('vercel regionClass declaration', () => {
  const { regions } = vercel({}) as unknown as { regions: RegionManager };

  it('is selectable with no or an empty failover list', () => {
    expect(regions.support()).toMatchObject({ placement: 'selectable' });
    expect(regions.support({ failoverRegions: [] } as never)).toMatchObject({ placement: 'selectable' });
    expect(regions.resolve('us-west', { failoverRegions: [] } as never)).toMatchObject({ status: 'supported', region: 'sfo1' });
  });

  it('is unknown when failover regions are set', () => {
    expect(regions.support({ failoverRegions: ['fra1'] } as never)).toMatchObject({ placement: 'unknown' });
  });

  it('resolves global areas without leaking non-US ids into us', () => {
    expect(regions.resolve('eu-central')).toMatchObject({ status: 'supported', region: 'fra1' });
    expect(regions.resolve('ca-central')).toMatchObject({ status: 'supported', region: 'yul1' });
    expect(regions.resolve('ap-northeast')).toMatchObject({ status: 'supported', region: 'hnd1' });
    expect(regions.resolve('us')).toMatchObject({ status: 'supported', region: 'iad1' });
  });

  it('scopes arm64 placement to iad1 while preserving the full provider catalog', () => {
    expect(regions.resolve('us-east', { architecture: 'arm64' } as never)).toMatchObject({ status: 'supported', region: 'iad1' });
    expect(regions.resolve('eu-central', { architecture: 'arm64' } as never)).toMatchObject({ status: 'unsupported' });

    const armProvider = vercel({ architecture: 'arm64' }) as unknown as { regions: RegionManager };
    expect(armProvider.regions.support()).toEqual({ placement: 'selectable', regions: { 'us-east': ['iad1'] } });
    expect(armProvider.regions.resolve('us-west')).toMatchObject({ status: 'unsupported' });
    expect(armProvider.regions.catalog!().regions['eu-central']).toEqual(['fra1']);
  });
});
