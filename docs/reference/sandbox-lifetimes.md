# Sandbox lifetime and lifecycle coverage

The table records SDK declarations and exposed methods. A provider can impose additional limits for the account, plan, region, or requested sandbox configuration. The hosted router applies its own eligibility checks. The values below also cover local and self-hosted adapters.

For a 72-hour placement request, use `minLifetimeMs: 259_200_000`. An unknown limit fails that check before create. For direct adapters, the SDK uses the minimum as the create timeout if the caller omits the timeout. The hosted provider forwards the minimum to the router.

A dash in the default column means the adapter publishes no default. Pause and resume describe method availability. The adapter source documents which state survives and which instance options affect support.

<!-- lifetimes-table:start -->
The SDK has 95 direct sandbox adapter declarations and 0 hosted router declaration. Of the direct adapters, 30 declare a finite limit, 51 declare no cap, and 13 still have an unresolved limit.

| Adapter | Declared maximum | Declared default | Extend | Pause and resume | 72-hour SDK check | One command |
| --- | --- | --- | --- | --- | --- | --- |
| [agent37](../../packages/agent37/src/metadata.ts#L65) | No cap | — | — | — | Eligible | 5 min |
| [agentcore](../../packages/aws/src/agentcore/metadata.ts#L40) | 8 h | 15 min | — | — | Excluded | 15 min |
| [agentcore](../../packages/aws/src/agentcore/metadata.ts#L40) | 8 h | 15 min | — | — | Excluded | 15 min |
| [agentuity](../../packages/agentuity/src/index.ts#L222) | Unknown | — | — | Yes | Excluded | 2 min |
| [amber](../../packages/amber/src/metadata.ts#L103) | No cap | 1 h | Yes | Yes | Eligible | No cap |
| [archil](../../packages/archil/src/metadata.ts#L143) | 30 min | — | — | Yes | Excluded | Unknown |
| [arker](../../packages/arker/src/metadata.ts#L95) | No cap | — | Yes | Yes | Eligible | No cap |
| [aws-ec2](../../packages/aws/src/ec2/metadata.ts#L59) | No cap | — | — | Yes | Eligible | 2 d (untimed 1 h) |
| [aws-ec2](../../packages/aws/src/ec2/metadata.ts#L59) | No cap | — | — | Yes | Eligible | 2 d (untimed 1 h) |
| [bead](../../packages/bead/src/index.ts#L266) | Unknown | 5 min | Yes | Yes | Excluded | Unknown |
| [beam](../../packages/beam/src/metadata.ts#L93) | No cap | 5 min | — | — | Eligible | Unknown (untimed 30 s) |
| [blaxel](../../packages/blaxel/src/metadata.ts#L85) | 7 d | — | Yes | Yes | Eligible | Unknown (untimed 5 min) |
| [boat](../../packages/boat/src/metadata.ts#L80) | 2 h | 1 h | Yes | Yes | Excluded | Unknown |
| [boxlite](../../packages/boxlite/src/metadata.ts#L51) | No cap | — | — | Yes | Eligible | 5 min (untimed 30 s) |
| [brezel](../../packages/brezel/src/index.ts#L179) | 30 d | 5 min | — | — | Eligible | 1 h (untimed 5 min) |
| [briq](../../packages/briq/src/metadata.ts#L54) | No cap | — | — | Yes | Eligible | 1 h (untimed 30 s) |
| [buddy](../../packages/buddy/src/metadata.ts#L140) | No cap | — | — | Yes | Eligible | 90 min (untimed 1 min) |
| [buildpulse](../../packages/buildpulse/src/index.ts#L668) | 1 d | — | — | Yes | Excluded | 10 min (untimed 5 min) |
| [cloud-run](../../packages/gcp/src/cloud-run/metadata.ts#L129) | No cap | — | — | — | Eligible | 5 min |
| [cloudflare](../../packages/cloudflare/src/metadata.ts#L151) | Unknown | — | — | — | Excluded | 15 min (untimed 30 s) |
| [cocoonstack](../../packages/cocoonstack/src/index.ts#L602) | 1 d | 5 min | — | — | Excluded | No cap (untimed 2 min) |
| [codesandbox](../../packages/codesandbox/src/metadata.ts#L98) | Unknown | — | — | Yes | Excluded | Unknown |
| [codewire](../../packages/codewire/src/metadata.ts#L100) | No cap | 1 h | Yes | Yes | Eligible | Unknown (untimed 1 min) |
| [collimate](../../packages/collimate/src/index.ts#L60) | 1 h | — | — | Yes | Excluded | 5 min |
| [corevelos](../../packages/corevelos/src/metadata.ts#L157) | 1 d | 10 min | Yes | Yes | Excluded | 10 min (untimed 2 min) |
| [createos-sandbox](../../packages/createos-sandbox/src/metadata.ts#L143) | No cap | — | — | Yes | Eligible | Unknown (untimed 1 min) |
| [cubicle](../../packages/cubicle/src/metadata.ts#L98) | No cap | — | — | Yes | Eligible | 7 d (untimed 1 min) |
| [daytona-v0](../../packages/daytona/src/metadata.ts#L131) | No cap | — | Yes | Yes | Eligible | 1 d (untimed 10 s) |
| [daytona](../../packages/daytona/src/metadata.ts#L131) | 1 d | 5 min | Yes | Yes | Excluded | No cap |
| [digitalocean](../../packages/digitalocean/src/index.ts#L386) | Unknown | — | — | Yes | Excluded | Unknown |
| [docker](../../packages/docker/src/index.ts#L143) | No cap | — | — | — | Eligible | No cap |
| [e2b](../../packages/e2b/src/metadata.ts#L133) | 1 h | 5 min | Yes | Yes | Excluded | Unknown |
| [ec2-firecrab](../../packages/ec2-firecrab/src/index.ts#L52) | No cap | — | — | Yes | Eligible | No cap (untimed 15 min) |
| [everstack](../../packages/everstack/src/metadata.ts#L79) | No cap | — | — | Yes | Eligible | 59 min (untimed 5 min) |
| [floo](../../packages/floo/src/index.ts#L57) | 1 h | — | — | Yes | Excluded | Unknown |
| [freestyle](../../packages/freestyle/src/metadata.ts#L103) | No cap | — | Yes | Yes | Eligible | 1 d (untimed 5 min) |
| [getrollouts](../../packages/getrollouts/src/index.ts#L366) | 1 h | 5 min | Yes | Yes | Excluded | 10 min (untimed 1 min) |
| [givemeanode](../../packages/givemeanode/src/metadata.ts#L110) | No cap | — | — | — | Eligible | 10 min (untimed 1 min) |
| [gravixlayer](../../packages/gravixlayer/src/metadata.ts#L74) | No cap | — | Yes | Yes | Eligible | Unknown (untimed 1 min) |
| [groundbox](../../packages/groundbox/src/metadata.ts#L85) | 1 h | 1 h | Yes | Yes | Excluded | 5 min (untimed 1 min) |
| [heaven](../../packages/heaven/src/metadata.ts#L80) | Unknown | — | — | Yes | Excluded | 1 h |
| [hopx](../../packages/hopx/src/index.ts#L418) | No cap | — | Yes | — | Eligible | Unknown (untimed 30 s) |
| [inis](../../packages/inis/src/index.ts#L492) | No cap | — | — | Yes | Eligible | 5 min (untimed 30 s) |
| [instabox](../../packages/instabox/src/index.ts) | 2 h | — | — | Yes | Excluded | 10 min (untimed 1 min) |
| [isorun](../../packages/isorun/src/metadata.ts#L89) | No cap | 5 min | — | Yes | Eligible | Unknown (untimed 5 min) |
| [just-bash](../../packages/just-bash/src/index.ts) | No cap | — | — | — | Eligible | No cap |
| [k8s](../../packages/k8s/src/index.ts#L276) | No cap | — | — | — | Eligible | No cap |
| [kedge](../../packages/kedge/src/index.ts#L258) | No cap | 5 min | — | Yes | Eligible | 10 min |
| [kosa8](../../packages/kosa8/src/index.ts#L664) | No cap | — | Yes | Yes | Eligible | 90 s |
| [kubi](../../packages/kubi/src/metadata.ts#L47) | No cap | 5 min | Yes | Yes | Eligible | 1 d |
| [leap0](../../packages/leap0/src/metadata.ts#L68) | 8 h | 5 min | — | Yes | Excluded | 5 min |
| [lelantos](../../packages/lelantos/src/index.ts#L409) | Unknown | 5 min | Yes | — | Excluded | 1 min |
| [lightning](../../packages/lightning/src/metadata.ts#L90) | No cap | — | Yes | Yes | Eligible | 30 s |
| [lithosbox](../../packages/lithosbox/src/metadata.ts#L80) | No cap | — | — | Yes | Eligible | No cap (untimed 110 s) |
| [lizard](../../packages/lizard/src/index.ts#L57) | 1 h | 5 min | Yes | Yes | Excluded | 5 min (untimed 1 min) |
| [lumicage](../../packages/lumicage/src/metadata.ts#L39) | 1 h | 5 min | Yes | Yes | Excluded | Unknown |
| [luxor](../../packages/luxor/src/metadata.ts#L101) | No cap | 30 min | Yes | Yes | Eligible | Unknown |
| [maritime](../../packages/maritime/src/index.ts#L379) | No cap | — | — | Yes | Eligible | 1 h |
| [microsandbox](../../packages/microsandbox/src/metadata.ts#L57) | No cap | — | — | Yes | Eligible | Unknown |
| [miosa](../../packages/miosa/src/metadata.ts#L188) | No cap | 5 min | — | Yes | Eligible | Unknown (untimed 30 s) |
| [modal](../../packages/modal/src/metadata.ts#L47) | 1 d | 5 min | — | — | Excluded | Unknown |
| [mosaic](../../packages/mosaic/src/metadata.ts#L163) | Unknown | — | — | Yes | Excluded | Unknown (untimed 2 min) |
| [munito](../../packages/munito/src/metadata.ts#L214) | 2 h | 1 h | Yes | Yes | Excluded | 30 min (untimed 5 min) |
| [namespace](../../packages/namespace/src/metadata.ts#L136) | Unknown | 1 h | Yes | — | Excluded | 5 min |
| [neevcloud](../../packages/neevcloud/src/index.ts#L48) | No cap | — | Yes | Yes | Eligible | Unknown |
| [northflank](../../packages/northflank/src/index.ts#L177) | No cap | — | — | Yes | Eligible | Unknown |
| [novita](../../packages/novita/src/metadata.ts#L100) | 1 h | 5 min | Yes | Yes | Excluded | Unknown (untimed 1 min) |
| [offbox](../../packages/offbox/src/metadata.ts#L74) | No cap | — | — | Yes | Eligible | 1 h (untimed 5 min) |
| [offstage](../../packages/offstage/src/metadata.ts#L62) | 1 d | — | — | — | Excluded | 30 min (untimed 10 min) |
| [opencomputer](../../packages/opencomputer/src/metadata.ts#L56) | Unknown | — | — | Yes | Excluded | Unknown (untimed 1 min) |
| [orble](../../packages/orble/src/metadata.ts#L58) | Unknown | — | — | Yes | Excluded | 10 min |
| [pcplace](../../packages/pcplace/src/metadata.ts#L65) | No cap | — | — | Yes | Eligible | 270 s (untimed 1 min) |
| [pethost](../../packages/pethost/src/metadata.ts#L74) | No cap | — | Yes | Yes | Eligible | Unknown |
| [platform](../../packages/platform/src/index.ts) | Router decides | — | Yes | Yes | Router decides | Router decides |
| [platinum](../../packages/platinum/src/index.ts#L717) | 1 d | — | Yes | Yes | Excluded | 85 s (untimed 30 s) |
| [promigence](../../packages/promigence/src/metadata.ts#L158) | 1 h | — | Yes | Yes | Excluded | Unknown |
| [quilt](../../packages/quilt/src/index.ts#L480) | Unknown | — | — | — | Excluded | 5 min |
| [railway](../../packages/railway/src/metadata.ts#L58) | No cap | — | — | — | Eligible | Unknown |
| [render](../../packages/render/src/index.ts#L222) | No cap | 1 d | — | — | Eligible | Unknown |
| [run-cloud](../../packages/run-cloud/src/metadata.ts#L51) | No cap | 5 min | — | Yes | Eligible | Unknown (untimed 5 min) |
| [runloop](../../packages/runloop/src/metadata.ts#L77) | 2 d | 30 min | — | — | Excluded | Unknown |
| [runtime](../../packages/runtime/src/index.ts#L577) | No cap | 30 min | Yes | Yes | Eligible | No cap |
| [sail](../../packages/sail/src/metadata.ts#L85) | No cap | — | — | Yes | Eligible | Unknown |
| [sandbox-cli](../../packages/sandbox-cli/src/index.ts#L306) | No cap | — | Yes | Yes | Eligible | 5 min |
| [sandbox0](../../packages/sandbox0/src/metadata.ts#L66) | No cap | — | — | Yes | Eligible | Unknown |
| [secure-exec](../../packages/secure-exec/src/index.ts#L125) | No cap | — | — | — | Eligible | Unknown |
| [sprites](../../packages/sprites/src/metadata.ts#L62) | No cap | — | — | Yes | Eligible | 10 min |
| [styne](../../packages/styne/src/metadata.ts#L112) | 1 h | 5 min | Yes | Yes | Excluded | Unknown |
| [superserve](../../packages/superserve/src/metadata.ts#L125) | No cap | — | — | Yes | Eligible | 5 min (untimed 30 s) |
| [tangle](../../packages/tangle/src/metadata.ts#L44) | Unknown | — | — | Yes | Excluded | 1 h (untimed 10 min) |
| [tensorlake](../../packages/tensorlake/src/metadata.ts#L71) | 2 h | — | — | Yes | Excluded | Unknown |
| [tuist](../../packages/tuist/src/metadata.ts#L107) | 1 d | 2 h | Yes | Yes | Excluded | 6 h (untimed 10 min) |
| [uno](../../packages/uno/src/metadata.ts#L116) | No cap | — | — | Yes | Eligible | 1 h (untimed 5 min) |
| [upstash](../../packages/upstash/src/metadata.ts#L68) | No cap | — | — | Yes | Eligible | 5 min |
| [vercel](../../packages/vercel/src/metadata.ts#L94) | 45 min | 5 min | Yes | Yes | Excluded | Unknown |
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
