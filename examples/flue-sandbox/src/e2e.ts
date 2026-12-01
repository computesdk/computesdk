// End-to-end check of the Flue adapter against a real routed sandbox.
//
// Creates one instance through the ComputeSDK router (no provider named),
// wraps it with the adapter, and drives every SandboxDriver operation plus the
// failure modes in README.md through Flue's own `sandboxFromDriver`. Writes
// e2e-report.json (each check's result and timing, and the provider the router
// picked) and exits non-zero when any check fails.
//
//   COMPUTE_API_KEY=... pnpm e2e        # or a stored `compute login`
//   LONG_EXEC_SECONDS=320 pnpm e2e      # also prove an exec longer than one request
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Sandbox } from '@flue/runtime';
import { compute } from 'computesdk';
import type { InstanceInterface } from 'computesdk';
import { computesdk as computesdk05 } from './flue-0.5/computesdk';
import { computesdk } from './sandboxes/computesdk';

type Check = { name: string; ok: boolean; ms: number; detail: string };

const checks: Check[] = [];
const longSeconds = Number(process.env.LONG_EXEC_SECONDS ?? 0);
/** FLUE_VARIANT=0.5 drives the Flue 0.5 connector through Flue 0.5's own session env. */
const variant = process.env.FLUE_VARIANT === '0.5' ? '0.5' : '2';

/**
 * The adapter under test as a Flue 2.x Sandbox. Flue 0.5's session env has the
 * same operations with `timeout` in seconds, so it is adapted to that shape.
 */
async function sandboxFor(instance: InstanceInterface): Promise<Sandbox> {
	if (variant === '2') return computesdk(instance).createSandbox({ id: 'flue-e2e' });
	const env = await computesdk05(instance).createSessionEnv({ id: 'flue-e2e' });
	return {
		...env,
		exec: (command: string, options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }) =>
			env.exec(command, {
				cwd: options?.cwd,
				env: options?.env,
				signal: options?.signal,
				timeout: options?.timeoutMs === undefined ? undefined : options.timeoutMs / 1000,
			}),
		resolvePath: (path: string) => env.resolvePath(path),
	} as unknown as Sandbox;
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function check(name: string, run: () => Promise<string | void>): Promise<void> {
	const started = Date.now();
	try {
		const detail = (await run()) ?? '';
		checks.push({ name, ok: true, ms: Date.now() - started, detail });
		console.log(`ok   ${name} (${Date.now() - started} ms)${detail ? ` — ${detail}` : ''}`);
	} catch (error) {
		const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		checks.push({ name, ok: false, ms: Date.now() - started, detail });
		console.log(`FAIL ${name} (${Date.now() - started} ms) — ${detail}`);
	}
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function driverChecks(sandbox: Sandbox): Promise<void> {
	await check('cwd is the instance default, absolute', async () => {
		const cwd = sandbox.resolvePath('.');
		assert(cwd.startsWith('/'), `cwd ${cwd} is not absolute`);
		return cwd;
	});

	await check('exec, one request: stdout, stderr and exit code stay separate', async () => {
		const result = await sandbox.exec('echo out; echo err >&2; exit 3', { timeoutMs: 30_000 });
		assert(result.stdout.trim() === 'out', `stdout ${JSON.stringify(result.stdout)}`);
		assert(result.stderr.trim() === 'err', `stderr ${JSON.stringify(result.stderr)}`);
		assert(result.exitCode === 3, `exit ${result.exitCode}`);
	});

	await check('exec, background process (no timeout): stdout, stderr and exit code', async () => {
		const result = await sandbox.exec('echo out; echo err >&2; exit 4');
		assert(result.stdout.trim() === 'out', `stdout ${JSON.stringify(result.stdout)}`);
		assert(result.stderr.trim() === 'err', `stderr ${JSON.stringify(result.stderr)}`);
		assert(result.exitCode === 4, `exit ${result.exitCode}`);
	});

	await check('exec forwards cwd and env', async () => {
		const result = await sandbox.exec('pwd; printf %s "$FLUE_E2E"', { cwd: '/tmp', env: { FLUE_E2E: 'it works' } });
		assert(result.stdout === '/tmp\nit works', `stdout ${JSON.stringify(result.stdout)}`);
	});

	const dir = `${sandbox.resolvePath('.')}/flue e2e/it's -dashed`;
	const text = `${dir}/notes "quoted".txt`;

	await check('mkdir recursive, then text round trip on a path with spaces, quotes and a dash', async () => {
		await sandbox.mkdir(dir, { recursive: true });
		const body = 'héllo\nwörld\n';
		await sandbox.writeFile(text, body);
		const back = await sandbox.readFile(text);
		assert(back === body, `read back ${JSON.stringify(back)}`);
	});

	await check('binary round trip, 6 MB of random bytes (chunked both ways)', async () => {
		const bytes = new Uint8Array(randomBytes(6 * 1024 * 1024));
		const path = `${dir}/random.bin`;
		await sandbox.writeFile(path, bytes);
		const back = await sandbox.readFileBuffer(path);
		assert(back.length === bytes.length, `length ${back.length}`);
		assert(sha(back) === sha(bytes), 'sha256 differs');
		const remote = (await sandbox.exec(`sha256sum ${JSON.stringify(path)} | cut -d' ' -f1`, { timeoutMs: 30_000 })).stdout.trim();
		assert(remote === sha(bytes), 'sha256 in the box differs');
		return `${bytes.length} bytes`;
	});

	await check('chunked write through a symlink keeps the link and the target mode', async () => {
		const target = `${dir}/target.bin`;
		const link = `${dir}/target-link`;
		await sandbox.exec(`printf old > ${JSON.stringify(target)} && chmod 640 ${JSON.stringify(target)} && ln -sf ${JSON.stringify(target)} ${JSON.stringify(link)}`, { timeoutMs: 30_000 });
		const bytes = new Uint8Array(randomBytes(4 * 1024 * 1024));
		await sandbox.writeFile(link, bytes);
		const after = (await sandbox.exec(`stat -c '%a' ${JSON.stringify(target)}; test -L ${JSON.stringify(link)} && echo link; sha256sum ${JSON.stringify(target)} | cut -d' ' -f1; ls -A ${JSON.stringify(dir)} | grep -c flue-upload || true`, { timeoutMs: 30_000 })).stdout.trim().split('\n');
		assert(after[0] === '640', `mode ${after[0]}`);
		assert(after[1] === 'link', 'symlink was replaced');
		assert(after[2] === sha(bytes), 'target content differs');
		assert(after[3] === '0', `${after[3]} staging file(s) left behind`);
		await sandbox.rm(link);
		await sandbox.rm(target);
	});

	await check('stat: file, directory and symlink', async () => {
		await sandbox.exec(`ln -sf ${JSON.stringify(text)} ${JSON.stringify(`${dir}/link`)}`, { timeoutMs: 30_000 });
		const file = await sandbox.stat(text);
		const folder = await sandbox.stat(dir);
		const link = await sandbox.stat(`${dir}/link`);
		assert(file.isFile && !file.isDirectory && file.size === Buffer.byteLength('héllo\nwörld\n'), `file ${JSON.stringify(file)}`);
		assert(folder.isDirectory && !folder.isFile, `dir ${JSON.stringify(folder)}`);
		assert(link.isSymbolicLink === true, `link ${JSON.stringify(link)}`);
	});

	await check('readdir and exists', async () => {
		const names = await sandbox.readdir(dir);
		assert(names.includes('notes "quoted".txt') && names.includes('random.bin'), `entries ${JSON.stringify(names)}`);
		assert(await sandbox.exists(text), 'exists(file) is false');
		assert(!(await sandbox.exists(`${dir}/missing`)), 'exists(missing) is true');
	});

	await check('readFile of a missing path rejects with its own error', async () => {
		const error = await sandbox.readFile(`${dir}/missing`).then(() => null, (e: unknown) => e);
		assert(error instanceof Error, 'did not reject');
		return error.message.slice(0, 120);
	});

	await check('rm: force on a missing path, then recursive', async () => {
		await sandbox.rm(`${dir}/missing`, { force: true });
		await sandbox.rm(`${sandbox.resolvePath('.')}/flue e2e`, { recursive: true });
		assert(!(await sandbox.exists(dir)), 'directory still exists');
	});

	await check('abort releases the caller and kills the background process', async () => {
		const controller = new AbortController();
		const marker = `flue-abort-${Date.now()}`;
		const pending = sandbox.exec(`sleep 120; echo ${marker}`, { signal: controller.signal }).then(() => null, (e: unknown) => e);
		await new Promise((resolve) => setTimeout(resolve, 5_000));
		const abortedAt = Date.now();
		controller.abort();
		const error = await pending;
		assert(error !== null, 'exec did not reject on abort');
		const releasedMs = Date.now() - abortedAt;
		await new Promise((resolve) => setTimeout(resolve, 5_000));
		const left = await sandbox.exec(`ps -eo args | grep -c '[s]leep 120' || true`, { timeoutMs: 30_000 });
		assert(left.stdout.trim() === '0', `${left.stdout.trim()} sleep process(es) still running`);
		return `released in ${releasedMs} ms`;
	});

	if (longSeconds > 0) {
		await Promise.all([
			check(`exec longer than one request (${longSeconds} s, no timeout)`, async () => {
				const result = await sandbox.exec(`sleep ${longSeconds}; echo finished`);
				assert(result.exitCode === 0 && result.stdout.trim() === 'finished', JSON.stringify(result));
			}),
			check('caller timeout over one request kills the process with exit 124', async () => {
				const timeoutMs = 285_000;
				const result = await sandbox.exec('sleep 900', { timeoutMs });
				assert(result.exitCode === 124, `exit ${result.exitCode}`);
				assert(result.stderr.includes('timed out'), `stderr ${JSON.stringify(result.stderr)}`);
			}),
		]);
	}
}

async function main(): Promise<void> {
	const startedAt = new Date().toISOString();
	let provider: string | null = null;
	let instanceId: string | null = null;
	let destroyed = false;
	const held: { instance: Awaited<ReturnType<typeof compute.instances.create>> | null } = { instance: null };

	await check(process.env.E2E_PROVIDER ? `create pinned to ${process.env.E2E_PROVIDER}` : 'create through the router (no provider named)', async () => {
		// E2E_PROVIDER pins one provider (to reproduce a provider-specific failure); unset, the router picks.
		const pinned = process.env.E2E_PROVIDER;
		const instance = await compute.instances.create({ timeout: 30 * 60_000, ...(pinned ? { providerOrder: [pinned] } : {}) });
		held.instance = instance;
		instanceId = instance.instanceId;
		const info = await instance.getInfo();
		provider = String(info.metadata?.provider ?? info.provider);
		return `${provider} ${instanceId}`;
	});

	try {
		const live = held.instance;
		if (live) {
			const sandbox = await sandboxFor(live);
			await driverChecks(sandbox);

			await check('instance destroyed under a running exec rejects with SandboxDiedError', async () => {
				// Settle into a value at once: the exec rejects while destroy is still in flight.
				const outcome = sandbox.exec('sleep 600').then(() => null, (e: unknown) => e);
				await new Promise((resolve) => setTimeout(resolve, 5_000));
				const destroyedAt = Date.now();
				await live.destroy();
				destroyed = true;
				const error = await outcome;
				// By name: Flue 2.x and the 0.5 connector each define SandboxDiedError.
				assert(error instanceof Error && error.name === 'SandboxDiedError', `rejected with ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
				return `detected ${Date.now() - destroyedAt} ms after destroy`;
			});
		}
	} finally {
		if (held.instance && !destroyed) await held.instance.destroy().catch(() => undefined);
	}

	const passed = checks.every((c) => c.ok);
	const report = { startedAt, finishedAt: new Date().toISOString(), flue: variant, provider, instanceId, longExecSeconds: longSeconds, passed, checks };
	const reportPath = process.env.E2E_REPORT ?? 'e2e-report.json';
	writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
	console.log(`\n${checks.filter((c) => c.ok).length}/${checks.length} checks passed on ${provider ?? 'no provider'} — ${reportPath}`);
	process.exitCode = passed ? 0 : 1;
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
