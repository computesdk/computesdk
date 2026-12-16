# Sandbox lifetime and lifecycle coverage

The table records SDK declarations and exposed methods. A provider can impose additional limits for the account, plan, region, or requested sandbox configuration. The hosted router applies its own eligibility checks. The values below also cover local and self-hosted adapters.

For a 72-hour placement request, use `minLifetimeMs: 259_200_000`. An unknown limit fails that check before create. For direct adapters, the SDK uses the minimum as the create timeout if the caller omits the timeout. The hosted provider forwards the minimum to the router.

A dash in the default column means the adapter publishes no default. Pause and resume describe method availability. The adapter source documents which state survives and which instance options affect support.

<!-- lifetimes-table:start -->
The SDK has 84 direct sandbox adapter declarations and 1 hosted router declaration. Of the direct adapters, 22 declare a finite limit, 40 declare no cap, and 22 still have an unresolved limit.

| Adapter | Declared maximum | Declared default | Extend | Pause and resume | 72-hour SDK check |
| --- | --- | --- | --- | --- | --- |
| [agent37](../../packages/agent37/src/metadata.ts#L65) | Unknown | — | — | — | Excluded |
| [agentcore](../../packages/aws/src/agentcore/metadata.ts#L40) | 8 h | 15 min | — | — | Excluded |
| [agentuity](../../packages/agentuity/src/index.ts#L222) | Unknown | — | — | Yes | Excluded |
| [amber](../../packages/amber/src/metadata.ts#L103) | No cap | 1 h | Yes | Yes | Eligible |
| [archil](../../packages/archil/src/metadata.ts#L133) | 1 d | 1 d | — | Yes | Excluded |
| [arker](../../packages/arker/src/metadata.ts#L94) | Unknown | — | Yes | Yes | Excluded |
| [aws-ec2](../../packages/aws/src/ec2/metadata.ts#L59) | No cap | — | — | Yes | Eligible |
| [bead](../../packages/bead/src/index.ts#L254) | Unknown | 5 min | Yes | Yes | Excluded |
| [beam](../../packages/beam/src/metadata.ts#L80) | No cap | 5 min | Yes | — | Eligible |
| [blaxel](../../packages/blaxel/src/metadata.ts#L77) | Unknown | — | Yes | Yes | Excluded |
| [boat](../../packages/boat/src/metadata.ts#L76) | No cap | 1 h | Yes | Yes | Eligible |
| [boxlite](../../packages/boxlite/src/metadata.ts#L52) | Unknown | — | — | Yes | Excluded |
| [brezel](../../packages/brezel/src/index.ts#L183) | 30 d | 5 min | — | — | Eligible |
| [briq](../../packages/briq/src/metadata.ts#L54) | No cap | — | — | Yes | Eligible |
| [buddy](../../packages/buddy/src/metadata.ts#L140) | No cap | — | — | Yes | Eligible |
| [buildpulse](../../packages/buildpulse/src/index.ts#L358) | 1 d | — | — | — | Excluded |
| [cloud-run](../../packages/gcp/src/cloud-run/metadata.ts#L128) | No cap | — | — | — | Eligible |
| [cloudflare](../../packages/cloudflare/src/metadata.ts#L151) | Unknown | — | — | — | Excluded |
| [cocoonstack](../../packages/cocoonstack/src/index.ts#L597) | 1 d | 5 min | — | — | Excluded |
| [codesandbox](../../packages/codesandbox/src/metadata.ts#L97) | Unknown | — | — | Yes | Excluded |
| [codewire](../../packages/codewire/src/metadata.ts#L104) | No cap | 1 h | Yes | Yes | Eligible |
| [collimate](../../packages/collimate/src/index.ts#L54) | 1 d | — | — | Yes | Excluded |
| [createos-sandbox](../../packages/createos-sandbox/src/metadata.ts#L143) | Unknown | — | — | Yes | Excluded |
| [daytona-v0](../../packages/daytona/src/metadata.ts#L114) | No cap | — | Yes | Yes | Eligible |
| [daytona](../../packages/daytona/src/metadata.ts#L114) | 1 d | 5 min | Yes | Yes | Excluded |
| [digitalocean](../../packages/digitalocean/src/index.ts#L374) | Unknown | — | — | Yes | Excluded |
| [docker](../../packages/docker/src/index.ts#L132) | No cap | — | — | — | Eligible |
| [e2b](../../packages/e2b/src/metadata.ts#L124) | 1 d | 5 min | Yes | Yes | Excluded |
| [ec2-firecrab](../../packages/ec2-firecrab/src/index.ts#L47) | No cap | — | — | Yes | Eligible |
| [freestyle](../../packages/freestyle/src/metadata.ts#L102) | No cap | — | Yes | Yes | Eligible |
| [getrollouts](../../packages/getrollouts/src/index.ts#L189) | 1 d | 5 min | Yes | Yes | Excluded |
| [givemeanode](../../packages/givemeanode/src/metadata.ts#L107) | No cap | — | — | — | Eligible |
| [gravixlayer](../../packages/gravixlayer/src/metadata.ts#L68) | No cap | — | Yes | Yes | Eligible |
| [groundbox](../../packages/groundbox/src/metadata.ts#L67) | 30 d | 1 h | Yes | Yes | Eligible |
| [heaven](../../packages/heaven/src/metadata.ts#L57) | No cap | — | — | Yes | Eligible |
| [hopx](../../packages/hopx/src/index.ts#L408) | No cap | — | Yes | — | Eligible |
| [inis](../../packages/inis/src/index.ts#L492) | No cap | — | — | Yes | Eligible |
| [instabox](../../packages/instabox/src/index.ts#L158) | No cap | — | — | Yes | Eligible |
| [isorun](../../packages/isorun/src/metadata.ts#L89) | No cap | 5 min | Yes | Yes | Eligible |
| [just-bash](../../packages/just-bash/src/index.ts) | No cap | — | — | — | Eligible |
| [k8s](../../packages/k8s/src/index.ts#L270) | No cap | — | — | — | Eligible |
| [kedge](../../packages/kedge/src/index.ts#L251) | Unknown | — | — | Yes | Excluded |
| [kosa8](../../packages/kosa8/src/index.ts#L645) | No cap | — | Yes | Yes | Eligible |
| [kubi](../../packages/kubi/src/metadata.ts#L44) | 30 d | 5 min | Yes | Yes | Eligible |
| [leap0](../../packages/leap0/src/metadata.ts#L67) | 8 h | 5 min | — | Yes | Excluded |
| [lelantos](../../packages/lelantos/src/index.ts#L391) | Unknown | 5 min | Yes | — | Excluded |
| [lightning](../../packages/lightning/src/metadata.ts#L89) | No cap | — | Yes | Yes | Eligible |
| [lithosbox](../../packages/lithosbox/src/metadata.ts#L73) | No cap | — | — | Yes | Eligible |
| [lizard](../../packages/lizard/src/index.ts#L232) | No cap | 5 min | Yes | Yes | Eligible |
| [lumicage](../../packages/lumicage/src/index.ts#L44) | 1 d | 5 min | Yes | Yes | Excluded |
| [maritime](../../packages/maritime/src/index.ts#L371) | No cap | — | — | Yes | Eligible |
| [microsandbox](../../packages/microsandbox/src/metadata.ts#L102) | Unknown | — | — | — | Excluded |
| [miosa](../../packages/miosa/src/metadata.ts#L188) | No cap | 5 min | — | Yes | Eligible |
| [modal](../../packages/modal/src/metadata.ts#L42) | 1 d | 5 min | — | — | Excluded |
| [mosaic](../../packages/mosaic/src/metadata.ts#L162) | Unknown | — | — | Yes | Excluded |
| [namespace](../../packages/namespace/src/metadata.ts#L135) | Unknown | 1 h | Yes | — | Excluded |
| [neevcloud](../../packages/neevcloud/src/index.ts#L47) | No cap | — | Yes | Yes | Eligible |
| [northflank](../../packages/northflank/src/index.ts#L173) | No cap | — | — | Yes | Eligible |
| [novita](../../packages/novita/src/metadata.ts#L89) | 1 d | 5 min | Yes | Yes | Excluded |
| [offstage](../../packages/offstage/src/index.ts#L362) | 1 d | — | — | — | Excluded |
| [opencomputer](../../packages/opencomputer/src/metadata.ts#L56) | Unknown | — | — | Yes | Excluded |
| [orble](../../packages/orble/src/metadata.ts#L58) | Unknown | — | — | Yes | Excluded |
| [pethost](../../packages/pethost/src/metadata.ts#L74) | No cap | — | Yes | Yes | Eligible |
| [platform](../../packages/platform/src/index.ts) | Router decides | — | Yes | — | Router decides |
| [platinum](../../packages/platinum/src/index.ts#L682) | 1 d | — | Yes | Yes | Excluded |
| [promigence](../../packages/promigence/src/metadata.ts#L151) | 1 d | — | Yes | Yes | Excluded |
| [quilt](../../packages/quilt/src/index.ts#L472) | Unknown | — | — | — | Excluded |
| [railway](../../packages/railway/src/metadata.ts#L56) | Unknown | — | — | — | Excluded |
| [render](../../packages/render/src/index.ts#L210) | 30 d | 1 d | — | — | Eligible |
| [run-cloud](../../packages/run-cloud/src/metadata.ts#L51) | No cap | 5 min | Yes | Yes | Eligible |
| [runloop](../../packages/runloop/src/metadata.ts#L72) | 2 d | 30 min | — | — | Excluded |
| [runtime](../../packages/runtime/src/index.ts#L429) | No cap | 30 min | Yes | Yes | Eligible |
| [sail](../../packages/sail/src/metadata.ts#L76) | No cap | — | — | Yes | Eligible |
| [sandbox-cli](../../packages/sandbox-cli/src/index.ts#L287) | No cap | — | Yes | Yes | Eligible |
| [sandbox0](../../packages/sandbox0/src/metadata.ts#L61) | No cap | — | Yes | Yes | Eligible |
| [secure-exec](../../packages/secure-exec/src/index.ts#L115) | No cap | — | — | — | Eligible |
| [sprites](../../packages/sprites/src/metadata.ts#L55) | Unknown | — | — | Yes | Excluded |
| [styne](../../packages/styne/src/metadata.ts#L102) | 1 d | 5 min | Yes | Yes | Excluded |
| [superserve](../../packages/superserve/src/metadata.ts#L123) | No cap | — | — | Yes | Eligible |
| [tangle](../../packages/tangle/src/metadata.ts#L43) | Unknown | — | — | Yes | Excluded |
| [tenki](../../packages/tenki/src/metadata.ts#L96) | No cap | 30 min | Yes | Yes | Eligible |
| [tensorlake](../../packages/tensorlake/src/metadata.ts#L70) | No cap | — | — | Yes | Eligible |
| [uno](../../packages/uno/src/metadata.ts#L110) | No cap | — | — | Yes | Eligible |
| [upstash](../../packages/upstash/src/metadata.ts#L67) | Unknown | — | — | Yes | Excluded |
| [vercel](../../packages/vercel/src/metadata.ts#L87) | 1 d | 5 min | Yes | Yes | Excluded |
<!-- lifetimes-table:end -->

## How a limit is declared

- **Finite maximum:** the vendor documents a hard maximum lifetime (docs, SDK validation or API schema).
- **No cap:** the vendor states a sandbox runs until it is deleted, or the infrastructure is self-hosted.
- **Unknown:** anything else. A missing lifetime field or silence in the docs is not evidence of no cap, so these providers never serve a minimum-lifetime request until the vendor confirms.

The declaration is the hard deadline only. Idle pause, sleep or hibernation is not counted; the adapter source notes it where it applies.

## Provider-specific notes

- **Run Cloud** has a 24-hour timed window; `timeoutSeconds: 0` disables it, so a longer timeout runs with no timer.
- **Luxor (Tenki)** caps the initial create at 24 hours and extends during create to reach longer timeouts. Total lifetime across extensions is not capped.
- **MIOSA** runs a timeout over 24 hours as `always_on`, which MIOSA documents as running until an explicit lifecycle action.
- **Tensorlake** sessions are unlimited on Pro and Enterprise, 2 hours on Free and 24 hours on Usage Credits.
- **Heaven** Computers close on 2026-12-24 and **Orble** shuts down on 2027-01-14.
