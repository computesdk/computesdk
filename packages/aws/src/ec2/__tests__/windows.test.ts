// Windows on EC2 (`os: 'windows'`), against mocked EC2 and SSM. The ways it can go wrong:
// - a Windows create boots the Linux launch template's AMI, or a Linux create gets a Windows AMI
// - a fleet launch drops the Windows AMI (a fleet has no top-level ImageId)
// - a Windows create waits only Linux's 2 minutes for SSM
// - Windows commands go to AWS-RunShellScript, or are built as sh
// - env/cwd values break out of their PowerShell strings
// - a failing native program or cmdlet reports exit 0
// - spilled output is read back with POSIX tools, or its files are never removed
// - a reattached instance (getById) forgets it is Windows
// - the metadata entry point declares a different OS list than the adapter
import { mockClient } from 'aws-sdk-client-mock';
import {
  CreateFleetCommand,
  DescribeInstancesCommand,
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type Instance,
} from '@aws-sdk/client-ec2';
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SSMClient,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EC2_WINDOWS_DEFAULT_IMAGE,
  MANAGED_TAG_KEY,
  SPILL_MARKER,
  buildPowerShellScript,
  ec2,
  launchPlan,
  outputS3Key,
  ssmDocument,
  windowsSpillScript,
  type Ec2Config,
  type Ec2Sandbox,
} from '../index';
import { ec2Metadata } from '../metadata';

const ec2Mock = mockClient(EC2Client);
const ssm = mockClient(SSMClient);

const INSTANCE_ID = 'i-0windows0000000a';
const COMMAND_ID = 'cmd-win-1';

function config(overrides: Partial<Ec2Config> = {}): Ec2Config {
  return { region: 'us-east-2', launchTemplate: 'computesdk-linux', pollIntervalMs: 1, readyTimeoutMs: 1_000, ...overrides };
}

function windowsInstance(overrides: Partial<Instance> = {}): Instance {
  return {
    InstanceId: INSTANCE_ID,
    InstanceType: 'm7i.large',
    Platform: 'Windows',
    LaunchTime: new Date('2026-12-31T00:00:00Z'),
    State: { Name: 'running', Code: 16 },
    Tags: [{ Key: MANAGED_TAG_KEY, Value: 'true' }],
    ...overrides,
  };
}

function mockLaunch(instance: Instance = windowsInstance()) {
  ec2Mock.on(RunInstancesCommand).resolves({ Instances: [{ InstanceId: INSTANCE_ID }] });
  ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: [INSTANCE_ID], Lifecycle: 'on-demand' }], Errors: [] });
  ec2Mock.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [instance] }] });
  ec2Mock.on(TerminateInstancesCommand).resolves({});
  ssm.on(DescribeInstanceInformationCommand).resolves({ InstanceInformationList: [{ InstanceId: INSTANCE_ID, PingStatus: 'Online' }] });
}

const sentScripts = () => ssm.commandCalls(SendCommandCommand).map((call) => call.args[0].input);

beforeEach(() => {
  ec2Mock.reset();
  ssm.reset();
});

describe('Windows OS declaration', () => {
  it('declares Linux and Windows, the same from the metadata entry point as from the adapter', () => {
    const provider = ec2(config());
    expect(provider.os.list()).toEqual(['linux', 'windows']);
    expect(ec2Metadata({}).os.list()).toEqual(['linux', 'windows']);
    expect(provider.os.resolve('windows')).toMatchObject({ status: 'supported', nativeOptions: { platform: 'windows' } });
    expect(provider.os.resolve('macos')).toMatchObject({ status: 'unsupported' });
  });

  it('refuses macOS before launching anything', async () => {
    mockLaunch();
    await expect(ec2(config()).sandbox.create({ os: 'macos' })).rejects.toMatchObject({ name: 'InstanceOsError', code: 'unsupported' });
    expect(ec2Mock.commandCalls(RunInstancesCommand)).toHaveLength(0);
  });
});

describe('Windows launch', () => {
  it('plans the Windows AMI over the Linux template, or a Windows template with its own AMI', () => {
    expect(launchPlan(config(), 'linux')).toEqual({ launchTemplate: 'computesdk-linux', launchTemplateVersion: undefined });
    expect(launchPlan(config(), 'windows')).toMatchObject({ launchTemplate: 'computesdk-linux', imageId: EC2_WINDOWS_DEFAULT_IMAGE });
    expect(launchPlan(config({ windows: { launchTemplate: 'lt-0abc', launchTemplateVersion: '3' } }), 'windows'))
      .toEqual({ launchTemplate: 'lt-0abc', launchTemplateVersion: '3' });
    expect(launchPlan(config({ windows: { launchTemplate: 'win', imageId: 'ami-0123' } }), 'windows'))
      .toMatchObject({ launchTemplate: 'win', imageId: 'ami-0123' });
  });

  it('boots the Windows AMI on os: windows and reports the platform', async () => {
    mockLaunch();
    const sandbox = await ec2(config()).sandbox.create({ os: 'windows' });
    const input = ec2Mock.commandCalls(RunInstancesCommand)[0]!.args[0].input;
    expect(input.ImageId).toBe(EC2_WINDOWS_DEFAULT_IMAGE);
    expect(input.LaunchTemplate).toEqual({ LaunchTemplateName: 'computesdk-linux', Version: '$Default' });
    expect((sandbox.getInstance() as Ec2Sandbox).platform).toBe('windows');
    expect((await sandbox.getInfo()).metadata).toMatchObject({ platform: 'windows' });
  });

  it('never sends an AMI on a Linux create', async () => {
    mockLaunch(windowsInstance({ Platform: undefined }));
    const sandbox = await ec2(config()).sandbox.create({ os: 'linux' });
    expect(ec2Mock.commandCalls(RunInstancesCommand)[0]!.args[0].input).not.toHaveProperty('ImageId');
    expect((sandbox.getInstance() as Ec2Sandbox).platform).toBe('linux');
  });

  it('puts the Windows AMI on every fleet override', async () => {
    mockLaunch();
    await ec2(config({ spot: true, instanceType: ['m7i.large', 'm6i.large'] })).sandbox.create({ os: 'windows' });
    const overrides = ec2Mock.commandCalls(CreateFleetCommand)[0]!.args[0].input.LaunchTemplateConfigs![0]!.Overrides!;
    expect(overrides).toEqual([
      { InstanceType: 'm7i.large', ImageId: EC2_WINDOWS_DEFAULT_IMAGE },
      { InstanceType: 'm6i.large', ImageId: EC2_WINDOWS_DEFAULT_IMAGE },
    ]);
  });

  it('adds an override for the AMI when the fleet has none of its own', async () => {
    mockLaunch();
    await ec2(config({ spot: true, windows: { imageId: 'ami-0win' } })).sandbox.create({ os: 'windows' });
    expect(ec2Mock.commandCalls(CreateFleetCommand)[0]!.args[0].input.LaunchTemplateConfigs![0]!.Overrides).toEqual([{ ImageId: 'ami-0win' }]);
  });

  it('waits for SSM with the Windows ready timeout, not Linux\'s', async () => {
    mockLaunch();
    ssm.on(DescribeInstanceInformationCommand).resolves({ InstanceInformationList: [] });
    await expect(ec2(config({ readyTimeoutMs: 100_000, windows: { readyTimeoutMs: 5 } })).sandbox.create({ os: 'windows' }))
      .rejects.toThrow(/did not come Online in SSM within 5ms/);
    expect(ec2Mock.commandCalls(TerminateInstancesCommand)).toHaveLength(1);
  });

  it('refuses an unknown native platform', async () => {
    mockLaunch();
    await expect(ec2(config()).sandbox.create({ platform: 'darwin' } as never)).rejects.toThrow(/platform must be "linux" or "windows"/);
  });
});

describe('PowerShell scripts', () => {
  it('builds the command with the framework\'s PowerShell wrapper', () => {
    const script = buildPowerShellScript('git --version', { env: { TOKEN: "it's" }, cwd: 'C:\\work' });
    expect(script).toContain("$env:TOKEN = 'it''s'");
    expect(script).toContain('& {\ngit --version\n}');
    expect(buildPowerShellScript('srv', { background: true })).toContain('Win32_Process');
  });

  it('spills through a UTF-8 child script whose output cmd.exe writes to files', () => {
    const script = windowsSpillScript("Write-Output 'héllo'", 'abc');
    const body = /FromBase64String\('([^']+)'\)/.exec(script)![1]!;
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe("[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\nWrite-Output 'héllo'");
    expect(script).toContain("'C:\\ProgramData\\computesdk-ssm\\abc.ps1'");
    expect(script).toContain('cmd.exe /d /c "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $__ps1 >$__out 2>$__err"');
    expect(script).toContain(`[Console]::Out.Write("${SPILL_MARKER} $__so $__se")`);
    expect(script).toContain('/inheritance:r');
    expect(script.endsWith('exit $__rc')).toBe(true);
  });

  it('names the PowerShell document and its S3 output keys', () => {
    expect(ssmDocument('windows')).toBe('AWS-RunPowerShellScript');
    expect(ssmDocument('linux')).toBe('AWS-RunShellScript');
    expect(outputS3Key('out/', 'c1', 'i-1', 'stdout', 'windows')).toBe('out/c1/i-1/awsrunPowerShellScript/0.awsrunPowerShellScript/stdout');
  });
});

describe('Windows runCommand', () => {
  async function windowsSandbox(overrides: Partial<Ec2Config> = {}) {
    mockLaunch();
    return ec2(config(overrides)).sandbox.create({ os: 'windows' });
  }

  it('runs through AWS-RunPowerShellScript and returns inline output', async () => {
    const sandbox = await windowsSandbox();
    ssm.on(SendCommandCommand).resolves({ Command: { CommandId: COMMAND_ID } });
    ssm.on(GetCommandInvocationCommand).resolves({ Status: 'Failed', ResponseCode: 2, StandardOutputContent: 'out\r\n', StandardErrorContent: 'err' });

    const result = await sandbox.runCommand('cmd /c exit 2');

    expect(result).toMatchObject({ stdout: 'out\r\n', stderr: 'err', exitCode: 2 });
    const [sent] = sentScripts();
    expect(sent!.DocumentName).toBe('AWS-RunPowerShellScript');
    expect(sent!.Parameters!.commands![0]).toContain('cmd.exe /d /c');
  });

  it('reads spilled output back with PowerShell and removes the spill files', async () => {
    const sandbox = await windowsSandbox();
    const out = Buffer.from(`x${'é'.repeat(20_000)}`);
    let n = 0;
    ssm.on(SendCommandCommand).callsFake(() => ({ Command: { CommandId: `cmd-${n++}` } }));
    ssm.on(GetCommandInvocationCommand).callsFake((input: { CommandId: string }) => {
      const script = sentScripts()[Number(input.CommandId.slice(4))]!.Parameters!.commands![0]!;
      if (script.includes('cmd.exe /d /c')) {
        return { Status: 'Success', ResponseCode: 0, StandardOutputContent: `${SPILL_MARKER} ${out.length} 0` };
      }
      const offset = Number(/Seek\((\d+)/.exec(script)?.[1] ?? 0);
      return { Status: 'Success', ResponseCode: 0, StandardOutputContent: out.subarray(offset, offset + 17_000).toString('base64') };
    });

    const result = await sandbox.runCommand('big');

    expect(result.stdout).toBe(out.toString('utf8'));
    const scripts = sentScripts();
    expect(scripts.every((s) => s.DocumentName === 'AWS-RunPowerShellScript')).toBe(true);
    const reads = scripts.map((s) => s.Parameters!.commands![0]!).filter((s) => s.includes('[IO.File]::OpenRead'));
    expect(reads).toHaveLength(Math.ceil(out.length / 17_000));
    const cleanup = scripts.map((s) => s.Parameters!.commands![0]!).filter((s) => s.startsWith('Remove-Item'));
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]).toMatch(/\.out', '.*\.err', '.*\.ps1' -Force/);
  });

  it('uses the PowerShell filesystem on a Windows sandbox', async () => {
    const sandbox = await windowsSandbox({ outputS3Bucket: 'bucket' });
    ssm.on(SendCommandCommand).resolves({ Command: { CommandId: COMMAND_ID } });
    ssm.on(GetCommandInvocationCommand).resolves({ Status: 'Success', ResponseCode: 0, StandardOutputContent: Buffer.from('data').toString('base64') });

    expect(await sandbox.filesystem.readFile('C:\\a.txt')).toBe('data');
    expect(sentScripts()[0]!.Parameters!.commands![0]).toContain('GetUnresolvedProviderPathFromPSPath');
  });
});

describe('reattach', () => {
  it('knows a Windows instance from EC2\'s Platform field', async () => {
    mockLaunch();
    const found = await ec2(config()).sandbox.getById(INSTANCE_ID);
    expect((found!.getInstance() as Ec2Sandbox).platform).toBe('windows');
    ssm.on(SendCommandCommand).resolves({ Command: { CommandId: COMMAND_ID } });
    ssm.on(GetCommandInvocationCommand).resolves({ Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' });
    await found!.runCommand('hostname');
    expect(sentScripts()[0]!.DocumentName).toBe('AWS-RunPowerShellScript');
  });
});

vi.setConfig({ testTimeout: 10_000 });
