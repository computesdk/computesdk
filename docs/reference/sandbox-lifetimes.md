# Sandbox lifetime and lifecycle coverage

The table records SDK declarations and exposed methods. A provider can impose additional limits for the account, plan, region, or requested sandbox configuration. The hosted router applies its own eligibility checks. The values below also cover local and self-hosted adapters.

For a 72-hour placement request, use `minLifetimeMs: 259_200_000`. An unknown limit fails that check before create. For direct adapters, the SDK uses the minimum as the create timeout if the caller omits the timeout. The hosted provider forwards the minimum to the router.

A dash in the default column means the adapter publishes no default. Pause and resume describe method availability. The adapter source documents which state survives and which instance options affect support.

<!-- lifetimes-table:start -->
The SDK has 84 direct sandbox adapter declarations and 1 hosted router declaration. Of the direct adapters, 28 declare a finite limit, 55 declare no cap, and 1 still has an unresolved limit.

| Adapter | Declared maximum | Declared default | Extend | Pause and resume | 72-hour SDK check |
| --- | --- | --- | --- | --- | --- |
| [agent37](../../packages/agent37/src/metadata.ts#L63) | No cap | — | — | — | Eligible |
| [agentcore](../../packages/aws/src/agentcore/metadata.ts#L40) | 8 h | 15 min | — | — | Excluded |
| [agentuity](../../packages/agentuity/src/index.ts#L232) | No cap | — | — | Yes | Eligible |
| [amber](../../packages/amber/src/metadata.ts#L103) | No cap | 1 h | Yes | Yes | Eligible |
| [archil](../../packages/archil/src/metadata.ts#L132) | 1 d | 1 d | — | Yes | Excluded |
| [arker](../../packages/arker/src/metadata.ts#L91) | No cap | — | Yes | Yes | Eligible |
| [aws-ec2](../../packages/aws/src/ec2/metadata.ts#L59) | No cap | — | — | Yes | Eligible |
| [bead](../../packages/bead/src/index.ts#L255) | 2147483647 s | 5 min | Yes | Yes | Eligible |
| [beam](../../packages/beam/src/metadata.ts#L80) | No cap | 5 min | Yes | — | Eligible |
| [blaxel](../../packages/blaxel/src/metadata.ts#L78) | No cap | — | Yes | Yes | Eligible |
| [boat](../../packages/boat/src/metadata.ts#L76) | No cap | 1 h | Yes | Yes | Eligible |
| [boxlite](../../packages/boxlite/src/metadata.ts#L57) | No cap | — | — | Yes | Eligible |
| [brezel](../../packages/brezel/src/index.ts#L188) | 30 d | 5 min | — | — | Eligible |
| [briq](../../packages/briq/src/metadata.ts#L64) | No cap | — | — | Yes | Eligible |
| [buddy](../../packages/buddy/src/metadata.ts#L145) | No cap | — | — | Yes | Eligible |
| [buildpulse](../../packages/buildpulse/src/index.ts#L372) | 1 d | — | — | — | Excluded |
| [cloud-run](../../packages/gcp/src/cloud-run/metadata.ts#L131) | No cap | — | — | — | Eligible |
| [cloudflare](../../packages/cloudflare/src/metadata.ts#L171) | 6 h | — | — | — | Excluded |
| [cocoonstack](../../packages/cocoonstack/src/index.ts#L607) | 1 d | 5 min | — | — | Excluded |
| [codesandbox](../../packages/codesandbox/src/metadata.ts#L105) | 1 d | — | — | Yes | Excluded |
| [codewire](../../packages/codewire/src/metadata.ts#L104) | No cap | 1 h | Yes | Yes | Eligible |
| [collimate](../../packages/collimate/src/index.ts#L56) | 1 d | — | — | Yes | Excluded |
| [createos-sandbox](../../packages/createos-sandbox/src/metadata.ts#L142) | No cap | — | — | Yes | Eligible |
| [daytona](../../packages/daytona/src/metadata.ts#L114) | 1 d | 5 min | Yes | Yes | Excluded |
| [daytona-v0](../../packages/daytona/src/metadata.ts#L114) | No cap | — | Yes | Yes | Eligible |
| [digitalocean](../../packages/digitalocean/src/index.ts#L389) | No cap | — | — | Yes | Eligible |
| [docker](../../packages/docker/src/index.ts#L135) | No cap | — | — | — | Eligible |
| [e2b](../../packages/e2b/src/metadata.ts#L124) | 1 d | 5 min | Yes | Yes | Excluded |
| [ec2-firecrab](../../packages/ec2-firecrab/src/index.ts#L46) | No cap | — | — | Yes | Eligible |
| [freestyle](../../packages/freestyle/src/metadata.ts#L107) | No cap | — | Yes | Yes | Eligible |
| [getrollouts](../../packages/getrollouts/src/index.ts#L198) | 1 d | 5 min | Yes | Yes | Excluded |
| [givemeanode](../../packages/givemeanode/src/metadata.ts#L107) | No cap | — | — | — | Eligible |
| [gravixlayer](../../packages/gravixlayer/src/metadata.ts#L68) | No cap | — | Yes | Yes | Eligible |
| [groundbox](../../packages/groundbox/src/metadata.ts#L67) | 30 d | 1 h | Yes | Yes | Eligible |
| [heaven](../../packages/heaven/src/metadata.ts#L57) | No cap | — | — | Yes | Eligible |
| [hopx](../../packages/hopx/src/index.ts#L425) | No cap | — | Yes | — | Eligible |
| [inis](../../packages/inis/src/index.ts#L514) | 1 d | — | — | Yes | Excluded |
| [instabox](../../packages/instabox/src/index.ts#L178) | No cap | — | — | Yes | Eligible |
| [isorun](../../packages/isorun/src/metadata.ts#L89) | No cap | 5 min | Yes | Yes | Eligible |
| [just-bash](../../packages/just-bash/src/index.ts) | No cap | — | — | — | Eligible |
| [k8s](../../packages/k8s/src/index.ts#L308) | No cap | — | — | — | Eligible |
| [kedge](../../packages/kedge/src/index.ts#L283) | 1 d | 5 min | — | Yes | Excluded |
| [kosa8](../../packages/kosa8/src/index.ts#L671) | No cap | — | Yes | Yes | Eligible |
| [kubi](../../packages/kubi/src/metadata.ts#L44) | 30 d | 5 min | Yes | Yes | Eligible |
| [leap0](../../packages/leap0/src/metadata.ts#L67) | 8 h | 5 min | — | Yes | Excluded |
| [lelantos](../../packages/lelantos/src/index.ts#L415) | Unknown | 5 min | Yes | — | Excluded |
| [lightning](../../packages/lightning/src/metadata.ts#L89) | No cap | — | Yes | Yes | Eligible |
| [lithosbox](../../packages/lithosbox/src/metadata.ts#L73) | No cap | — | — | Yes | Eligible |
| [lizard](../../packages/lizard/src/index.ts#L242) | No cap | 5 min | Yes | Yes | Eligible |
| [lumicage](../../packages/lumicage/src/index.ts#L44) | 1 d | 5 min | Yes | Yes | Excluded |
| [maritime](../../packages/maritime/src/index.ts#L389) | No cap | — | — | Yes | Eligible |
| [microsandbox](../../packages/microsandbox/src/metadata.ts#L60) | No cap | 15 min | — | — | Eligible |
| [miosa](../../packages/miosa/src/metadata.ts#L188) | No cap | 5 min | — | Yes | Eligible |
| [modal](../../packages/modal/src/metadata.ts#L42) | 1 d | 5 min | — | — | Excluded |
| [mosaic](../../packages/mosaic/src/metadata.ts#L162) | No cap | — | — | Yes | Eligible |
| [namespace](../../packages/namespace/src/metadata.ts#L139) | No cap | 1 h | Yes | — | Eligible |
| [neevcloud](../../packages/neevcloud/src/index.ts#L47) | No cap | — | Yes | Yes | Eligible |
| [northflank](../../packages/northflank/src/index.ts#L191) | No cap | — | — | Yes | Eligible |
| [novita](../../packages/novita/src/metadata.ts#L90) | 1 d | 5 min | Yes | Yes | Excluded |
| [offstage](../../packages/offstage/src/index.ts#L368) | 1 d | — | — | — | Excluded |
| [opencomputer](../../packages/opencomputer/src/metadata.ts#L56) | No cap | — | — | Yes | Eligible |
| [orble](../../packages/orble/src/metadata.ts#L60) | No cap | — | — | Yes | Eligible |
| [pethost](../../packages/pethost/src/metadata.ts#L78) | No cap | — | Yes | Yes | Eligible |
| [platform](../../packages/platform/src/index.ts) | Router decides | — | Yes | — | Router decides |
| [platinum](../../packages/platinum/src/index.ts#L694) | 1 d | — | Yes | Yes | Excluded |
| [promigence](../../packages/promigence/src/metadata.ts#L151) | 1 d | — | Yes | Yes | Excluded |
| [quilt](../../packages/quilt/src/index.ts#L483) | No cap | — | — | — | Eligible |
| [railway](../../packages/railway/src/metadata.ts#L55) | No cap | — | — | — | Eligible |
| [render](../../packages/render/src/index.ts#L219) | 30 d | 1 d | — | — | Eligible |
| [run-cloud](../../packages/run-cloud/src/metadata.ts#L47) | 1 d | 5 min | Yes | Yes | Excluded |
| [runloop](../../packages/runloop/src/metadata.ts#L72) | 2 d | 30 min | — | — | Excluded |
| [runtime](../../packages/runtime/src/index.ts#L426) | No cap | 30 min | Yes | Yes | Eligible |
| [sail](../../packages/sail/src/metadata.ts#L76) | No cap | — | — | Yes | Eligible |
| [sandbox-cli](../../packages/sandbox-cli/src/index.ts#L302) | No cap | — | Yes | Yes | Eligible |
| [sandbox0](../../packages/sandbox0/src/metadata.ts#L62) | No cap | — | Yes | Yes | Eligible |
| [secure-exec](../../packages/secure-exec/src/index.ts#L203) | No cap | — | — | — | Eligible |
| [sprites](../../packages/sprites/src/metadata.ts#L52) | No cap | — | — | Yes | Eligible |
| [styne](../../packages/styne/src/metadata.ts#L102) | 1 d | 5 min | Yes | Yes | Excluded |
| [superserve](../../packages/superserve/src/metadata.ts#L123) | No cap | — | — | Yes | Eligible |
| [tangle](../../packages/tangle/src/metadata.ts#L51) | No cap | — | — | Yes | Eligible |
| [tenki](../../packages/tenki/src/metadata.ts#L94) | No cap | 30 min | Yes | Yes | Eligible |
| [tensorlake](../../packages/tensorlake/src/metadata.ts#L81) | No cap | — | — | Yes | Eligible |
| [uno](../../packages/uno/src/metadata.ts#L114) | No cap | — | — | Yes | Eligible |
| [upstash](../../packages/upstash/src/metadata.ts#L72) | No cap | — | — | Yes | Eligible |
| [vercel](../../packages/vercel/src/metadata.ts#L87) | 1 d | 5 min | Yes | Yes | Excluded |
<!-- lifetimes-table:end -->

## Provider-specific constraints

A finite maximum is the longest a quiet job is sure to keep running. Several providers have no deadline but freeze or stop a sandbox that looks idle; for those the adapter turns the idle timer off, or stretches it to the requested lifetime, whenever a create passes `timeout` (or `minLifetimeMs`).

- **Railway** supports disabling idle deletion on Hobby and Pro. Trial and Free require a short idle timer. The SDK disables idle deletion by default for long lifetime requests. [Railway sandbox idle timeout](https://docs.railway.com/sandboxes#disable-the-idle-timeout)
- **Luxor (Tenki)** caps the initial create at 24 hours. The SDK applies additional lifetime in increments of at most 24 hours before returning the sandbox. [Luxor session lifetime](https://luxor.ai/docs/sandbox/sessions#session-lifetime)
- **Run Cloud** supports a 24-hour configured window. An extension can start a new window. The provider-native `timeoutSeconds: 0` selects a persistent workload.
- **Cloudflare** stops a container (processes and disk lost) after its inactivity timeout, at most 6 hours; work inside the container doesn't count as activity. The bridge Worker raises the timeout to the requested lifetime, so redeploy it (feature `lifetime`) for lifetimes past its configured `SANDBOX_INACTIVITY_TIMEOUT_MS`. [Cloudflare sandbox lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/)
- **CodeSandbox** hibernates a VM with no SDK calls or exposed-host requests for its hibernation timeout, at most 24 hours. The SDK sends the requested lifetime as that timeout. [CodeSandbox sandboxes](https://codesandbox.io/docs/sdk/sandboxes)
- **Briq** sleeps a briq unused for its `sleep` window. The SDK sets the window to the requested lifetime, or `"never"` past 7 days, which needs the Pro plan. [Briq lifecycle and sleep](https://briq.cloud/docs/concepts/lifecycle-and-sleep.md)
- **Freestyle**, **Pethost** and **Orble** pause idle sandboxes by default. A requested lifetime turns that off unless the caller configures the idle timer.
- **Tensorlake** sessions are unlimited on Pro and Enterprise, 2 hours on Free and 24 hours on Usage Credits. **Upstash** keep-alive (used past its 6-hour idle window) needs a paid plan. Lower plans get the provider's own error.
- **Sandbox0** supports filesystem-only pause and resume and a TTL refresh; `ttl` and `hard_ttl` default to disabled. [Sandbox0 lifecycle](https://sandbox0.ai/docs/sandbox#ttl-vs-hard-ttl)
- **Tangle** stops compute and keeps disk state. Its limits page lists no maximum for `maxLifetimeSeconds`, and its SDK validates none; this is the least certain no-cap declaration. [Tangle limits](https://docs.tangle.tools/sandbox/limits#sandbox-lifetimes)
- **Lelantos** publishes no limit (its docs site returns 404), so it stays unknown and is never chosen for a minimum-lifetime request.
- **Heaven** Computers close on 2026-12-24 and **Orble** shuts down on 2027-01-14.
