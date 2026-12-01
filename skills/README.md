# ComputeSDK agent skills

List the skills published from this monorepo.

```bash
npx skills add computesdk/computesdk --list
```

Install the skills that match your workflow.

| Skill | Use it for |
| --- | --- |
| `computesdk-router` | Hosted sandboxes, provider discovery and account selection through the TypeScript SDK, CLI, REST or MCP |
| `computesdk` | TypeScript applications using direct vendor or local adapters |
| `e2b-sandbox`, `docker-sandbox` and other provider skills | A specific adapter's setup and the Router command where supported |
| `compute-sandboxes-cli` | CLI commands for hosted sandboxes, processes, files, previews and snapshots |
| `compute-actions-cli` | CLI commands for hosted Actions CI |

```bash
npx skills add computesdk/computesdk --skill computesdk-router
npx skills add computesdk/computesdk --skill computesdk --skill e2b-sandbox
```

To switch an existing install from `computesdk/sandbox-skills`, remove those
skills from the relevant project or global scope, then reinstall their names
using `computesdk/computesdk`.

## Maintain provider skills

Edit the adapter's `packages/<provider>/README.md` for direct SDK setup and
examples. Update the [Router provider catalog](../docs/providers/README.md) when
Router IDs or starters change. The Router skill also checks live org availability,
including providers added after an existing skill installation.

Regenerate the checked-in provider skills and Router reference with
`node scripts/generate-sandbox-skills.mjs`. CI runs the same script with
`--check` to detect missing or outdated generated files. Handwritten skills
can be edited directly.
