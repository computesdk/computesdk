import { setMaxListeners } from 'node:events';
import * as http2 from 'node:http2';
import * as https from 'node:https';
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import {
  X509Certificate,
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Worker } from 'node:worker_threads';
import * as zlib from 'node:zlib';

const DEFAULT_SITE_URL = 'https://sandbox.agent.cloud';
const DEFAULT_AGENT_HOME = '/home/agent';
const PROD_PASS_PUBKEYS =
  'pk_67639911b9e6459e:1da347fbacfd834390bcee83b7e080d54e08d136b39dc40ab38002f8f2fb178c';
const PLACEMENT_AAD = Buffer.from('amber-pass-v1:placement');
const PLACEMENT_ISSUER = 'https://sandbox.agent.cloud';
const MAX_TOKEN_BYTES = 8 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const WRITE_BATCH_BYTES = 8 * (5 + MAX_FRAME_BYTES);
const DOOR_SOCKET_HIGH_WATER_MARK = 2 * 1024 * 1024;
/** Keep chunked `application/x-amber-frames` POST streams comfortably under amber-door's 512 MiB ceiling (PLC-22). */
const MAX_CHUNKED_COPY_IN_BYTES = 500 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_DOOR_FILE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_WAIT_PAUSED_TIMEOUT_MS = 15_000;
const DEFAULT_WAIT_PAUSED_POLL_MS = 100;
const DEFAULT_TTL_SECONDS = 3_600;
const DEFAULT_PREWARM_SESSIONS = 1;
const MAX_ADAPTIVE_PREWARM_BOXES = 32;
const MAX_DOOR_TLS_TICKETS = 256;
const doorTlsTickets = new Map<string, { session: Buffer; certificate: Buffer }>();
const MAX_PREWARM_SESSIONS = 8;
const PREWARM_CONCURRENCY = 4;
/** How long the site keeps a session pass good (MAX_PASS_LIFE_SECS in its pass.ts), and the margin kept for clock skew. */
const SESSION_PASS_LIFE_SECS = 300;
const SESSION_PASS_SKEW_SECS = 60;
/** The fewest and the most session passes that one shared `GET /api/v1/sandboxes/{id}?sessions=N` asks for. */
const MIN_SESSIONS_ASKED = 4;
const MAX_SESSIONS_ASKED = 16;
/**
 * How long after an upload that switched to frames another one counts as a repeat upload: its prewarm asks the site
 * for MIN_SESSIONS_ASKED passes, so the uploads after it find a pass held.
 */
const REPEAT_UPLOAD_MS = 60_000;
/** The most unspent session passes the client holds for one sandbox. */
const MAX_HELD_SEEDS = 16;
/**
 * The most short operations of one sandbox that bind sessions of their own at one time. A short operation that finds
 * both lanes busy waits for one to hand its connection over, which keeps the sessions a host registers low.
 */
const MAX_REUSABLE_LANES_PER_BOX = 2;
/** How long a short operation waits for a busy lane before it binds a session of its own, so a slow one never holds it. */
const LANE_WAIT_MS = 250;
const INPUT_END = Buffer.from([3, 0, 0, 0, 0]);
/** The content type of a stream whose frames go in a request body, and come back in the answer's body (PLC-22). */
const FRAMES_TYPE = 'application/x-amber-frames';
/** The largest request body that the Door takes, so the largest stream that can go with its frames in a body. */
const DOOR_BODY_BYTES = 64 * 1024;
/** How long a stream in a body waits for the last chunk of its answer after its End frame, to keep the connection. */
const ANSWER_END_WAIT_MS = 1_000;
/** A stream with no bytes for this long is dropped. The host sends a keepalive frame every 30 s, even to a paused box. */
const STALL_TIMEOUT_MS = 90_000;
/** Streams a download may use in all: the first, and up to three that resume or start again. */
const COPY_OUT_ATTEMPTS = 4;
const COPY_OUT_BACKOFF_MS = [250, 500, 1_000];
const COPY_OUT_RETRY_CODES = new Set(['stream_dropped', 'stream_stalled', 'service_restarting', 'service_unreachable', 'no_reply']);
const DOOR_KEEPALIVE_MS = 15_000;
/** How long a proven Door socket waits in the idle pool, and how many wait for one box. */
const DOOR_IDLE_TTL_MS = 60_000;
const MAX_IDLE_PER_DOOR = 4;
/** amber-door allows 256 open connections per source address on a host, so idle sockets to all its boxes share 128. */
const MAX_IDLE_DOORS_PER_HOST = 128;
const MAX_TRACKED_BOXES = 2_048;
/**
 * The Door allows 32 connections per source address that have not yet sent an authenticated request. Fresh dials to
 * one Door take one of 24 slots until their first reply, which leaves room for other clients in the process.
 */
const MAX_UNPROVEN_PER_DOOR = 24;
/** Background Door DELETEs take at most 2 unproven slots per Door so foreground traffic always has at least 22 free. */
const MAX_BG_DELETES_PER_DOOR = 2;
/** One keep-alive pool for site calls, shared by every client in the process. Idle sockets do not hold Node open. */
const SITE_AGENT = new https.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 15_000 });
const CLIENT_TEST_STATE = Symbol('AmberClient test state');
const REMEMBER_BOX_HOME = Symbol('AmberClient remember box home');
const PERSON_NAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
// The service's own rule for a template name (summationai/amber, crates/amber-api/src/rules.rs, template_name):
// 1 to 64 ASCII letters, digits, dashes and underscores. No dot, so a name is never a path or a dotted file.
const TEMPLATE_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_PERSON_NAMES = new Set(['agent', 'owner', 'root']);
const RESERVED_PERSON_HOME_ROOTS = new Set([
  'bin',
  'boot',
  'dev',
  'etc',
  'lib',
  'lib64',
  'proc',
  'root',
  'run',
  'sbin',
  'srv',
  'sys',
  'tmp',
  'usr',
  'var',
]);

/** A counting semaphore. `acquire` resolves with the function that gives the slot back. */
class Slots {
  #free: number;
  readonly #waiting: Array<() => void> = [];

  constructor(size: number) {
    this.#free = size;
  }

  private releaseOne(): void {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#free += 1;
  }

  async acquire(timeoutMs?: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw safeError('Amber Door connection aborted, so no request was sent');
    if (timeoutMs !== undefined && timeoutMs <= 0) throw safeError('Amber Door request timed out');
    if (this.#free > 0) {
      this.#free -= 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const remove = () => {
          const at = this.#waiting.indexOf(grant);
          if (at >= 0) this.#waiting.splice(at, 1);
        };
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          remove();
          cleanup();
          reject(safeError('Amber Door connection aborted, so no request was sent'));
        };
        const grant = () => {
          if (settled) {
            this.releaseOne();
            return;
          }
          settled = true;
          cleanup();
          resolve();
        };
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            remove();
            cleanup();
            reject(safeError('Amber Door request timed out'));
          }, timeoutMs);
          timer.unref?.();
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        this.#waiting.push(grant);
      });
    }
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.releaseOne();
    };
  }
}

/** Unproven-dial slots by Door address, for the whole process: the Door counts by source address. */
const unprovenSlots = new Map<string, Slots>();
const bgDeleteSlots = new Map<string, Slots>();

function doorSlots(placement: PlacementAnswer): Slots {
  const key = `${placement.host}|${placement.port}`;
  let slots = unprovenSlots.get(key);
  if (!slots) {
    slots = new Slots(MAX_UNPROVEN_PER_DOOR);
    unprovenSlots.set(key, slots);
  }
  return slots;
}

function doorBgDeleteSlots(placement: PlacementAnswer): Slots {
  const key = `${placement.host}|${placement.port}`;
  let slots = bgDeleteSlots.get(key);
  if (!slots) {
    slots = new Slots(MAX_BG_DELETES_PER_DOOR);
    bgDeleteSlots.set(key, slots);
  }
  return slots;
}

/** A pooled socket is good only for the same box name, Door and pins it was proven against. */
function doorKey(placement: PlacementAnswer): string {
  return [placement.sname, placement.host, placement.port, placement.pin.toString('hex'), placement.nextPin?.toString('hex') ?? ''].join('|');
}

interface IdleDoor {
  socket: tls.TLSSocket;
  since: number;
  detach: () => void;
  /** Takes the socket out of its own client's pool and closes it. */
  evict: () => void;
}

/**
 * Idle sockets of every client in this process, by Door host (`host|port`), in the order they were parked.
 * amber-door counts connections per source address, so all clients share one budget per host. Each client still
 * reuses only the sockets in its own pool.
 */
const idleOnDoorHost = new Map<string, Set<IdleDoor>>();

/** Closes the oldest idle sockets to one Door host, across all clients, until at most 128 are left. */
function capIdleDoorsOnHost(doorHost: string): void {
  const parked = idleOnDoorHost.get(doorHost);
  while (parked && parked.size > MAX_IDLE_DOORS_PER_HOST) {
    const oldest = parked.values().next().value as IdleDoor;
    oldest.evict();
    parked.delete(oldest);
  }
}
const REQUEST_LABEL_KEY = 'computesdk_req';
const SAFE_ERROR_CODE = /^[a-z0-9_.-]{1,64}$/;

import type { AmberConfig, AmberPerson } from './metadata.js';
export type { AmberConfig, AmberPerson } from './metadata.js';

/** A volume: a disk of the account that outlives its sandboxes, mounted in one at a time to write (VOL-4). */
export interface AmberVolumeData {
  id: string;
  name: string | null;
  labels?: Record<string, string>;
  size_gib: number;
  state: string;
  attached: Array<{ sandbox: string; mode: 'rw' | 'ro'; mount_path: string }>;
  stored_bytes: number | null;
  created_at?: string;
  [key: string]: unknown;
}

export interface AmberCreateVolumeOptions {
  /** Whole GiB, from 1 through 64. */
  sizeGib: number;
  name?: string;
  labels?: Record<string, string>;
}

/** A volume to mount in a new sandbox. One at most in v1. `rw` by default: one sandbox writes, or many read. */
export interface AmberVolumeMount {
  id: string;
  mountPath: string;
  mode?: 'rw' | 'ro';
}

export interface AmberBoxData {
  id: string;
  state?: string;
  size?: string;
  name?: string;
  template?: string;
  vcpus?: number;
  memory_mib?: number;
  labels?: Record<string, string>;
  created_at?: string;
  expires_at?: string | null;
  ready_ms?: number;
  fork_of?: string;
  [key: string]: unknown;
}

export interface AmberCreateOptions {
  size?: 'mu' | 's' | 'm' | 'l';
  name?: string;
  labels?: Record<string, string>;
  network?: 'none' | 'default' | 'public';
  ttlSeconds?: number | null;
  readyTimeoutMs?: number;
  template?: string;
  /** A Linux username to provision, or `root` to run the sandbox's commands as root. */
  user?: string;
  person?: AmberPerson | null;
  volumes?: AmberVolumeMount[];
}

/**
 * A fork boots from its parent's disk and keeps its parent's network mode and user, so it takes none of those. It
 * runs its commands as root if its parent does, or if it asks with `user: 'root'`.
 */
export type AmberForkOptions = Omit<AmberCreateOptions, 'network' | 'template' | 'person' | 'user' | 'volumes'> & {
  /** Whether to pre-bind background Door sessions on the forked sandbox. Defaults to `ttlSeconds !== null`. */
  prewarm?: boolean;
  user?: 'root';
  /**
   * A fork never takes its parent's volume, and the host refuses to fork a parent that holds one, unless this is
   * true: then the fork starts with no volume (VOL-5).
   */
  detachVolumes?: boolean;
};

export interface AmberCopyInOptions {
  /** When true, asks a sequence-91+ host to create missing parent directories automatically. */
  createParents?: boolean;
}

export interface AmberWaitUntilPausedOptions {
  /** Maximum time in milliseconds to wait for the sandbox to reach a paused state. Defaults to 15_000. */
  timeoutMs?: number;
  /** Delay in milliseconds between `refresh()` polls while waiting. Defaults to 100. */
  pollIntervalMs?: number;
}

export interface AmberExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  background?: boolean;
  /** Runs this command as root, or not, in place of the sandbox's own setting (`user: 'root'`). */
  asRoot?: boolean;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface AmberExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  runId?: string;
}

export interface PlacementAnswer {
  kid: string;
  iat: number;
  exp: number;
  sid: string;
  sname: string;
  gen: number;
  mid: string;
  host: string;
  port: number;
  pin: Buffer;
  nextPin?: Buffer;
}

interface ResolvedConfig {
  apiKey: string;
  siteUrl: string;
  timeoutMs: number;
  ttlSeconds: number | null;
  network: 'none' | 'default' | 'public';
  size?: 'mu' | 's' | 'm' | 'l';
  prewarmSessions: number;
  prewarmSessionsExplicit: boolean;
  prewarmSite: boolean;
  user?: string;
  person?: AmberPerson | null;
  passPubkeys: string;
}

interface BoxCommand {
  root: boolean;
  home?: string;
}

interface HttpReply {
  httpVersion: '1.0' | '1.1';
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
  earlyBytes: Buffer;
}

interface SessionSeed {
  placement: PlacementAnswer;
  pass: string;
  used: boolean;
  /** When the pass stops being good to spend, in ms: its expiry less a margin for clock skew (seedExpiry). */
  expiresAtMs: number;
}

/** What the client holds for one sandbox's sessions: its latest placement, and passes not yet spent, oldest first. */
interface BoxSessions {
  placement: PlacementAnswer;
  seeds: SessionSeed[];
  /** When an upload on this placement last switched to frames, by `performance.now()`. */
  lastUploadSwitchAt?: number;
}

/** A caller that waits for a session pass from a site request that it shares with others (AmberClient.acquireSeed). */
interface SeedWaiter {
  background: boolean;
  /** A prewarm after an upload that came soon after another: its request asks for MIN_SESSIONS_ASKED passes. */
  repeatUpload?: boolean;
  /** When the caller stops waiting, in ms. */
  deadlineMs: number;
  /** The request it waits for now. */
  refill?: SeedRefill;
  /** Gives the caller its pass. A background caller gets null for a sandbox that is cold or moved. */
  give: (seed: SessionSeed | null) => void;
  fail: (error: unknown) => void;
}

/** One `GET /api/v1/sandboxes/{id}` that the callers of one sandbox share for their passes. */
interface SeedRefill {
  epoch: number;
  waiters: SeedWaiter[];
  /** Set when the request goes out. It is aborted once no caller waits for it. */
  controller?: AbortController;
}

interface BoundSession {
  socket: tls.TLSSocket;
  placement: PlacementAnswer;
  fromCache: boolean;
}

/** The short operations of one sandbox that hold or bind a session now, and those that wait for one to end. */
interface BoxLanes {
  epoch: number;
  active: number;
  /** First come, first served. A waiter gets a live session, or null when it must bind one of its own. */
  waiting: Array<(bound: BoundSession | null) => void>;
}

interface ParkedSession {
  socket: tls.TLSSocket;
  placement: PlacementAnswer;
  since: number;
  idleEntry: IdleDoor;
}

interface PrewarmJob {
  epoch: number;
  repeatUpload: boolean;
  controller: AbortController;
  started: boolean;
  claimed: boolean;
  promise: Promise<{ socket: tls.TLSSocket; placement: PlacementAnswer } | null>;
}

export interface AmberClientDependencies {
  siteRequest?: (
    method: string,
    target: string,
    body: Record<string, unknown> | undefined,
  ) => Promise<Record<string, unknown>>;
  connectDoor?: (placement: PlacementAnswer, timeoutMs: number) => Promise<tls.TLSSocket>;
  /** How long a command or copy stream may send nothing before it counts as dropped. Defaults to 90 s. */
  stallTimeoutMs?: number;
  /** Waits before each download retry. Defaults to 250, 500 and 1000 ms. */
  copyRetryDelaysMs?: readonly number[];
  /** zstd for copies to a Door that takes it. Defaults to the one in `node:zlib`, when it has one; null turns it off. */
  zstd?: ZstdCodec | null;
}

interface DoorTrustStat {
  uid: number;
  mode: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

interface DoorReadPlatform {
  getuid?: (() => number) | null;
  noFollowFlag?: number;
  nonBlockFlag?: number;
}

export function sanitizeErrorText(text: string): string {
  return text
    .replace(/\b(?:Bearer|AmberPass)\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/\bX-Amber-Session-Pass:\s*[A-Za-z0-9._~+/=-]+/gi, 'X-Amber-Session-Pass: [redacted]')
    .replace(/(?:amber_[A-Za-z0-9_-]{20,}|amk_[A-Za-z0-9_-]+)/g, '[redacted]')
    .replace(/\b[0-9a-fA-F]{64}\b/g, '[redacted]')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ac0\.app\b/gi, '[redacted]')
    .replace(/\[[0-9a-fA-F:]+\](?::\d{1,5})?/g, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[redacted]');
}

function normalizeErrorCode(value: unknown): string {
  return typeof value === 'string'
    && SAFE_ERROR_CODE.test(value)
    && sanitizeErrorText(value) === value
    ? value
    : 'internal';
}

function safeError(message: string, status?: number, code?: string): Error & { status?: number; code?: string } {
  const error = new Error(sanitizeErrorText(message)) as Error & { status?: number; code?: string };
  error.name = 'AmberError';
  error.status = status;
  error.code = code === undefined ? undefined : normalizeErrorCode(code);
  return error;
}

function verifyDoorTrust(file: DoorTrustStat, parent: DoorTrustStat, currentUid: number): void {
  if (!file.isFile() || !parent.isDirectory()) throw safeError('Amber door config must be a plain file in a plain directory');
  if (file.uid !== currentUid || parent.uid !== currentUid) {
    throw safeError('Amber door config and its parent directory must be owned by the current user');
  }
  if ((file.mode & 0o022) !== 0 || (parent.mode & 0o022) !== 0) {
    throw safeError('Amber door config and its parent directory must not be group or world writable');
  }
}

function readDoorFile(doorPath: string, platform: DoorReadPlatform = {}): string | undefined {
  const getuid =
    platform.getuid !== undefined
      ? platform.getuid
      : typeof process.getuid === 'function'
        ? process.getuid
        : null;
  const noFollow = platform.noFollowFlag ?? fsConstants.O_NOFOLLOW ?? 0;
  const nonBlock = platform.nonBlockFlag ?? fsConstants.O_NONBLOCK ?? 0;
  if (getuid === null || !noFollow) {
    try {
      lstatSync(doorPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw safeError('Amber door config requires POSIX ownership and safe symlink handling');
    }
    throw safeError('Amber door config requires POSIX ownership and safe symlink handling');
  }

  let fd: number;
  try {
    fd = openSync(doorPath, fsConstants.O_RDONLY | noFollow | nonBlock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw safeError('Amber door config could not be opened safely');
  }
  try {
    const file = fstatSync(fd);
    const parent = lstatSync(dirname(doorPath));
    verifyDoorTrust(file, parent, getuid());
    if (file.size > MAX_DOOR_FILE_BYTES) throw safeError('Amber door config is too large');
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(4_096);
    for (;;) {
      const count = readSync(fd, scratch, 0, scratch.length, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_DOOR_FILE_BYTES) throw safeError('Amber door config is too large');
      chunks.push(Buffer.from(scratch.subarray(0, count)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch (error) {
    if ((error as Error).name === 'AmberError') throw error;
    throw safeError('Amber door config could not be read safely');
  } finally {
    closeSync(fd);
  }
}

function doorSettings(
  doorPath = join(homedir(), '.amber', 'door'),
  platform: DoorReadPlatform = {},
): Record<string, string> {
  const text = readDoorFile(doorPath, platform);
  if (text === undefined) return {};
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (key === 'AMBER_SITE_URL' && value) out[key] = value;
  }
  return out;
}

function validateApiKey(raw: string, source: string): string {
  const value = raw.replace(/[ \t\r\n]+$/, '');
  if (!value || !/^[\x21-\x7e]+$/.test(value)) {
    throw safeError(`${source} does not contain a valid Amber API key`);
  }
  return value;
}

function hasUnsafeHomeCodeUnit(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // Reject `:` (/etc/passwd delimiter) and ASCII/C1 control characters (0x00..0x1F, 0x7F..0x9F).
    if (code === 0x3a || code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
    // Reject lone UTF-16 surrogates while allowing valid surrogate pairs.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function validateAmberHomeDir(home: unknown, field = 'Amber person.home'): string {
  if (
    typeof home !== 'string'
    || !home.startsWith('/')
    || Buffer.byteLength(home, 'utf8') > 255
    || hasUnsafeHomeCodeUnit(home)
  ) {
    throw safeError(
      `${field} must be a normalized absolute POSIX path of at most 255 bytes without colons, control characters, or lone surrogates`,
    );
  }
  const parts = home.slice(1).split('/');
  if (
    parts.length === 0
    || parts.some((part) => part.length === 0 || part === '.' || part === '..')
  ) {
    throw safeError(`${field} must be a normalized absolute POSIX path without empty, ".", or ".." segments`);
  }
  if (RESERVED_PERSON_HOME_ROOTS.has(parts[0])) {
    throw safeError(`${field} must be outside system directory /${parts[0]}`);
  }
  return home;
}

export function validateAmberPerson(value: unknown): AmberPerson {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw safeError('Amber person must be an object with name and home strings, or null');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (key !== 'name' && key !== 'home') {
      throw safeError('Amber person accepts only name and home fields');
    }
  }
  const record = value as Record<string, unknown>;
  const { name, home } = record;
  if (typeof name !== 'string' || !PERSON_NAME_PATTERN.test(name) || RESERVED_PERSON_NAMES.has(name)) {
    throw safeError(
      'Amber person.name must match /^[a-z_][a-z0-9_-]{0,31}$/ and must not be "root", "agent", or "owner"',
    );
  }
  return { name, home: validateAmberHomeDir(home, 'Amber person.home') };
}

export function validateAmberTemplate(value: unknown): string {
  if (typeof value !== 'string' || !TEMPLATE_SLUG_PATTERN.test(value)) {
    throw safeError('Amber template must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  return value;
}

export function normalizeAmberUser(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw safeError('Amber user must be a Linux username');
  const user = value.trim();
  if (!user) return undefined;
  if (user === 'root') return user;
  if (!PERSON_NAME_PATTERN.test(user) || RESERVED_PERSON_NAMES.has(user)) {
    throw safeError('Amber user must match /^[a-z_][a-z0-9_-]{0,31}$/ and must not be "agent" or "owner"');
  }
  return user;
}

function resolveOptionalPerson(value: unknown): AmberPerson | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return validateAmberPerson(value);
}

function extractBoxPersonHome(data: AmberBoxData): string | undefined {
  if (typeof data.home === 'string') {
    try {
      return validateAmberHomeDir(data.home, 'Amber sandbox home');
    } catch {
      return undefined;
    }
  }
  const raw = data.person;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawHome = (raw as Record<string, unknown>).home;
  if (typeof rawHome !== 'string') return undefined;
  try {
    return validateAmberHomeDir(rawHome, 'Amber sandbox home');
  } catch {
    return undefined;
  }
}

function isPausedBoxState(state: string | undefined): boolean {
  return state === 'suspended' || state === 'paused';
}

function isTerminalUnpausableBoxState(state: string | undefined): boolean {
  return state === 'deleting' || state === 'deleted' || state === 'failed' || state === 'error' || state === 'lost';
}

function resolveAmberConfigWithDoor(
  config: AmberConfig,
  loadDoorSettings: () => Record<string, string>,
): ResolvedConfig {
  let apiKey: string;
  if (config.apiKey !== undefined) {
    apiKey = validateApiKey(config.apiKey, 'apiKey');
  } else if (process.env.AMBER_API_KEY !== undefined) {
    apiKey = validateApiKey(process.env.AMBER_API_KEY, 'AMBER_API_KEY');
  } else {
    try {
      apiKey = validateApiKey(readFileSync(join(homedir(), '.amber', 'key'), 'utf8'), '~/.amber/key');
    } catch (error) {
      if ((error as Error).name === 'AmberError') throw error;
      throw safeError('Missing Amber API key. Pass apiKey, set AMBER_API_KEY, or run amber login.');
    }
  }

  const siteUrl = config.siteUrl
    ?? config.baseUrl
    ?? process.env.AMBER_SITE_URL
    ?? loadDoorSettings().AMBER_SITE_URL
    ?? DEFAULT_SITE_URL;
  let parsed: URL;
  try {
    parsed = new URL(siteUrl);
  } catch {
    throw safeError('Amber site URL must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw safeError('Amber site URL must be a valid HTTPS URL');
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';

  const timeoutMs = config.timeout ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw safeError('Amber timeout must be a positive integer');
  const ttlSeconds = config.ttlSeconds === undefined ? DEFAULT_TTL_SECONDS : config.ttlSeconds;
  if (ttlSeconds !== null && (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 604_800)) {
    throw safeError('Amber ttlSeconds must be null or an integer from 1 through 604800');
  }
  if (config.size !== undefined && !['mu', 's', 'm', 'l'].includes(config.size)) {
    throw safeError('Amber size must be mu, s, m, or l');
  }
  if (config.network !== undefined && !['none', 'default', 'public'].includes(config.network)) {
    throw safeError('Amber network must be "none", "default", or "public"');
  }
  const prewarmSessions = config.prewarmSessions ?? DEFAULT_PREWARM_SESSIONS;
  if (!Number.isInteger(prewarmSessions) || prewarmSessions < 0 || prewarmSessions > MAX_PREWARM_SESSIONS) {
    throw safeError(`Amber prewarmSessions must be an integer from 0 through ${MAX_PREWARM_SESSIONS}`);
  }
  if (config.prewarmSite !== undefined && typeof config.prewarmSite !== 'boolean') {
    throw safeError('Amber prewarmSite must be true or false');
  }
  const person = resolveOptionalPerson(config.person);
  const user = normalizeAmberUser(config.user);
  const resolvedSite = parsed.toString().replace(/\/$/, '');

  return {
    apiKey,
    siteUrl: resolvedSite,
    timeoutMs,
    ttlSeconds,
    network: config.network ?? 'default',
    size: config.size,
    prewarmSessions,
    prewarmSessionsExplicit: config.prewarmSessions !== undefined,
    prewarmSite: config.prewarmSite ?? resolvedSite === DEFAULT_SITE_URL,
    user,
    person,
    passPubkeys: config.passPubkeys ?? PROD_PASS_PUBKEYS,
  };
}

export function resolveAmberConfig(config: AmberConfig): ResolvedConfig {
  return resolveAmberConfigWithDoor(config, doorSettings);
}

type Cbor = number | string | Buffer | Cbor[] | Map<Cbor, Cbor> | { tag: number; value: Cbor } | boolean | null;

function encodeHead(major: number, value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw safeError('Invalid CBOR integer');
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value <= 0xff) return Buffer.from([(major << 5) | 24, value]);
  if (value <= 0xffff) {
    const out = Buffer.alloc(3);
    out[0] = (major << 5) | 25;
    out.writeUInt16BE(value, 1);
    return out;
  }
  if (value <= 0xffffffff) {
    const out = Buffer.alloc(5);
    out[0] = (major << 5) | 26;
    out.writeUInt32BE(value, 1);
    return out;
  }
  const out = Buffer.alloc(9);
  out[0] = (major << 5) | 27;
  out.writeBigUInt64BE(BigInt(value), 1);
  return out;
}

function encodeCbor(value: Cbor, depth = 0): Buffer {
  if (depth > 16) throw safeError('CBOR nesting is too deep');
  if (typeof value === 'number') {
    return value >= 0 ? encodeHead(0, value) : encodeHead(1, -1 - value);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([encodeHead(2, value.length), value]);
  if (typeof value === 'string') {
    const raw = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeHead(3, raw.length), raw]);
  }
  if (Array.isArray(value)) {
    if (value.length > 128) throw safeError('CBOR array is too large');
    return Buffer.concat([encodeHead(4, value.length), ...value.map((item) => encodeCbor(item, depth + 1))]);
  }
  if (value instanceof Map) {
    if (value.size > 128) throw safeError('CBOR map is too large');
    const pairs = [...value.entries()].map(([key, item]) => ({ key: encodeCbor(key, depth + 1), item }));
    pairs.sort((a, b) => Buffer.compare(a.key, b.key));
    return Buffer.concat([
      encodeHead(5, pairs.length),
      ...pairs.flatMap(({ key, item }) => [key, encodeCbor(item, depth + 1)]),
    ]);
  }
  if (value && typeof value === 'object' && 'tag' in value) {
    return Buffer.concat([encodeHead(6, value.tag), encodeCbor(value.value, depth + 1)]);
  }
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  throw safeError('Unsupported CBOR value');
}

class CborDecoder {
  private offset = 0;

  constructor(private readonly data: Buffer) {}

  decode(): Cbor {
    if (!this.data.length || this.data.length > MAX_TOKEN_BYTES) throw safeError('Invalid placement token');
    const value = this.item(0);
    if (this.offset !== this.data.length) throw safeError('Invalid placement token');
    return value;
  }

  private take(length: number): Buffer {
    if (length < 0 || this.offset + length > this.data.length) throw safeError('Invalid placement token');
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  private argument(info: number): number {
    if (info < 24) return info;
    let value: number;
    if (info === 24) {
      value = this.take(1)[0];
      if (value < 24) throw safeError('Invalid placement token');
      return value;
    }
    if (info === 25) {
      value = this.take(2).readUInt16BE(0);
      if (value <= 0xff) throw safeError('Invalid placement token');
      return value;
    }
    if (info === 26) {
      value = this.take(4).readUInt32BE(0);
      if (value <= 0xffff) throw safeError('Invalid placement token');
      return value;
    }
    if (info === 27) {
      const wide = this.take(8).readBigUInt64BE(0);
      if (wide <= BigInt(0xffffffff) || wide > BigInt(Number.MAX_SAFE_INTEGER)) throw safeError('Invalid placement token');
      return Number(wide);
    }
    throw safeError('Invalid placement token');
  }

  private item(depth: number): Cbor {
    if (depth > 16) throw safeError('Invalid placement token');
    const head = this.take(1)[0];
    const major = head >> 5;
    const info = head & 31;
    if (major === 0) return this.argument(info);
    if (major === 1) return -1 - this.argument(info);
    if (major === 2) return Buffer.from(this.take(this.argument(info)));
    if (major === 3) {
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(this.take(this.argument(info)));
      } catch {
        throw safeError('Invalid placement token');
      }
    }
    if (major === 4) {
      const count = this.argument(info);
      if (count > 128) throw safeError('Invalid placement token');
      return Array.from({ length: count }, () => this.item(depth + 1));
    }
    if (major === 5) {
      const count = this.argument(info);
      if (count > 128) throw safeError('Invalid placement token');
      const map = new Map<Cbor, Cbor>();
      let previous: Buffer | undefined;
      for (let index = 0; index < count; index += 1) {
        const start = this.offset;
        const key = this.item(depth + 1);
        const encoded = this.data.subarray(start, this.offset);
        if (previous && Buffer.compare(previous, encoded) >= 0) throw safeError('Invalid placement token');
        previous = encoded;
        map.set(key, this.item(depth + 1));
      }
      return map;
    }
    if (major === 6) return { tag: this.argument(info), value: this.item(depth + 1) };
    if (major === 7 && info === 20) return false;
    if (major === 7 && info === 21) return true;
    if (major === 7 && info === 22) return null;
    throw safeError('Invalid placement token');
  }
}

function decodeCbor(data: Buffer): Cbor {
  return new CborDecoder(data).decode();
}

function strictBase64Url(text: string): Buffer {
  if (!text || text.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(text)) throw safeError('Invalid placement token');
  const decoded = Buffer.from(text, 'base64url');
  if (decoded.length > MAX_TOKEN_BYTES || decoded.toString('base64url') !== text) throw safeError('Invalid placement token');
  return decoded;
}

function mapValue(map: Map<Cbor, Cbor>, key: Cbor): Cbor | undefined {
  for (const [candidate, value] of map) {
    if (candidate === key) return value;
  }
  return undefined;
}

function signingKeys(raw: string): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  for (const entry of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
    const [claimed, hex] = entry.includes(':') ? entry.split(':', 2) : ['', entry];
    if (!/^[0-9a-f]{64}$/.test(hex)) throw safeError('Invalid Amber placement signing key configuration');
    const key = Buffer.from(hex, 'hex');
    const kid = `pk_${createHash('sha256').update(key).digest().subarray(0, 8).toString('hex')}`;
    if (claimed && claimed !== kid) throw safeError('Invalid Amber placement signing key configuration');
    keys.set(kid, key);
  }
  if (!keys.size) throw safeError('Amber placement signing key set is empty');
  return keys;
}

function isValidSni(value: string): boolean {
  return value.length >= 3 && value.length <= 128 && value.includes('.') && value.split('.').every((label) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
  );
}

function parseAddress(value: string): { host: string; port: number } {
  let host = '';
  let portText = '';
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 2 || value[close + 1] !== ':') throw safeError('Invalid placement token');
    host = value.slice(1, close);
    portText = value.slice(close + 2);
    if (!/^[0-9a-fA-F:]+$/.test(host) || !host.includes(':')) throw safeError('Invalid placement token');
  } else {
    const parts = value.split(':');
    if (parts.length !== 2) throw safeError('Invalid placement token');
    [host, portText] = parts;
    const octets = host.split('.');
    if (octets.length !== 4 || octets.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
      throw safeError('Invalid placement token');
    }
  }
  if (!/^[1-9]\d{0,4}$/.test(portText)) throw safeError('Invalid placement token');
  const port = Number(portText);
  if (port > 65535) throw safeError('Invalid placement token');
  return { host, port };
}

export function verifyPlacementToken(
  token: string,
  expectedSandboxId: string,
  passPubkeys = PROD_PASS_PUBKEYS,
  nowSeconds = Math.floor(Date.now() / 1000),
): PlacementAnswer {
  const decoded = decodeCbor(strictBase64Url(token));
  if (!decoded || typeof decoded !== 'object' || !('tag' in decoded) || decoded.tag !== 18 || !Array.isArray(decoded.value)) {
    throw safeError('Invalid placement token');
  }
  const [protectedBytes, unprotected, payload, signature] = decoded.value;
  if (
    decoded.value.length !== 4 ||
    !Buffer.isBuffer(protectedBytes) ||
    !(unprotected instanceof Map) ||
    unprotected.size !== 0 ||
    !Buffer.isBuffer(payload) ||
    !Buffer.isBuffer(signature) ||
    signature.length !== 64
  ) {
    throw safeError('Invalid placement token');
  }
  const protectedHeaders = decodeCbor(protectedBytes);
  if (!(protectedHeaders instanceof Map) || protectedHeaders.size !== 2 || mapValue(protectedHeaders, 1) !== -8) {
    throw safeError('Invalid placement token');
  }
  const rawKid = mapValue(protectedHeaders, 4);
  if (!Buffer.isBuffer(rawKid)) throw safeError('Invalid placement token');
  const kid = rawKid.toString('utf8');
  if (!/^pk_[0-9a-f]{16}$/.test(kid)) throw safeError('Invalid placement token');
  const publicKey = signingKeys(passPubkeys).get(kid);
  if (!publicKey) throw safeError('Invalid placement token');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKey]);
  const signed = encodeCbor(['Signature1', protectedBytes, PLACEMENT_AAD, payload]);
  if (!verifySignature(null, signed, createPublicKey({ key: spki, format: 'der', type: 'spki' }), signature)) {
    throw safeError('Invalid placement token');
  }

  const claims = decodeCbor(payload);
  if (!(claims instanceof Map)) throw safeError('Invalid placement token');
  const known = new Set(['v', 'typ', 'alg', 'iss', 'kid', 'iat', 'exp', 'sid', 'sname', 'gen', 'mid', 'addr', 'pin', 'next_pin']);
  const values: Record<string, Cbor> = {};
  for (const [key, value] of claims) {
    if (typeof key !== 'string' || !known.has(key) || key in values) throw safeError('Invalid placement token');
    values[key] = value;
  }
  const { v, typ, alg, iss, iat, exp, sid, sname, gen, mid, addr, pin, next_pin: nextPin } = values;
  if (v !== 1 || typ !== 'placement' || alg !== 'Ed25519' || iss !== PLACEMENT_ISSUER || values.kid !== kid) {
    throw safeError('Invalid placement token');
  }
  if (typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat || exp - iat > 43_200) {
    throw safeError('Invalid placement token');
  }
  if (iat > nowSeconds + 30 || nowSeconds > exp + 30) throw safeError('Invalid placement token');
  if (typeof sid !== 'string' || !/^box_[a-z2-7]{16}$/.test(sid) || sid !== expectedSandboxId) {
    throw safeError('Invalid placement token');
  }
  if (typeof sname !== 'string' || !isValidSni(sname)) throw safeError('Invalid placement token');
  if (typeof gen !== 'number' || gen < 1 || typeof mid !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(mid)) {
    throw safeError('Invalid placement token');
  }
  if (typeof addr !== 'string' || !Buffer.isBuffer(pin) || pin.length !== 32) throw safeError('Invalid placement token');
  if (nextPin !== undefined && (!Buffer.isBuffer(nextPin) || nextPin.length !== 32)) throw safeError('Invalid placement token');
  const { host, port } = parseAddress(addr);
  return { kid, iat, exp, sid, sname, gen, mid, host, port, pin, nextPin: nextPin as Buffer | undefined };
}

export function verifyDoorCertificate(
  certDer: Buffer,
  pin: Buffer,
  nextPin?: Buffer,
  now = new Date(),
): void {
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(certDer);
  } catch {
    throw safeError('Amber Door presented an unreadable certificate, so no request was sent');
  }
  const spki = certificate.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const digest = createHash('sha256').update(spki).digest();
  const firstMatch = pin.length === digest.length && timingSafeEqual(pin, digest);
  const nextMatch = nextPin !== undefined && nextPin.length === digest.length && timingSafeEqual(nextPin, digest);
  if (!firstMatch && !nextMatch) {
    throw safeError('Amber Door certificate did not match the signed placement, so no request was sent');
  }
  const validFrom = Date.parse(certificate.validFrom);
  const validTo = Date.parse(certificate.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now.getTime() < validFrom || now.getTime() > validTo) {
    throw safeError('Amber Door certificate is outside its validity window, so no request was sent');
  }
}

export function connectPinnedDoor(
  placement: PlacementAnswer,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
  unrefSocket = false,
): Promise<tls.TLSSocket> {
  if (signal?.aborted) {
    return Promise.reject(safeError('Amber Door connection aborted, so no request was sent'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const ticketKey = `${placement.host}|${placement.port}|${placement.sname}`;
    let ticket = doorTlsTickets.get(ticketKey);
    if (ticket) {
      doorTlsTickets.delete(ticketKey);
      try {
        verifyDoorCertificate(ticket.certificate, placement.pin, placement.nextPin);
        doorTlsTickets.set(ticketKey, ticket);
      } catch {
        ticket = undefined;
      }
    }
    let verifiedCertificate: Buffer | undefined;
    const socket = tls.connect({
      host: placement.host,
      port: placement.port,
      servername: placement.sname,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: false,
      session: ticket?.session,
      highWaterMark: DOOR_SOCKET_HIGH_WATER_MARK,
    } as tls.ConnectionOptions);
    socket.on('session', (session: Buffer) => {
      if (!verifiedCertificate) return;
      doorTlsTickets.delete(ticketKey);
      doorTlsTickets.set(ticketKey, { session, certificate: verifiedCertificate });
      if (doorTlsTickets.size > MAX_DOOR_TLS_TICKETS) {
        const oldest = doorTlsTickets.keys().next().value;
        if (oldest !== undefined) doorTlsTickets.delete(oldest);
      }
    });
    if (unrefSocket) socket.unref?.();
    // Disable Nagle so small HTTP requests and frames flush immediately without delayed-ACK stalls.
    socket.setNoDelay(true);
    const cleanupAbort = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('error', fail);
      socket.destroy();
      reject(safeError('Amber Door connection aborted, so no request was sent'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      doorTlsTickets.delete(ticketKey);
      socket.destroy();
      reject(safeError('Amber Door TLS handshake timed out, so no request was sent'));
    }, timeoutMs);
    timer.unref?.();
    const fail = () => {
      doorTlsTickets.delete(ticketKey);
      verifiedCertificate = undefined;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      socket.destroy();
      reject(safeError('Amber Door could not be reached, so no request was sent'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      if (settled) return;
      try {
        if (socket.getProtocol() !== 'TLSv1.3') throw safeError('Amber Door did not negotiate TLS 1.3, so no request was sent');
        // A resumed TLS 1.3 handshake authenticates with the original session's secret and may omit the certificate.
        const certificate = socket.getPeerCertificate(true)?.raw
          ?? (socket.isSessionReused() ? ticket?.certificate : undefined);
        if (!certificate) throw safeError('Amber Door presented no certificate, so no request was sent');
        verifyDoorCertificate(certificate, placement.pin, placement.nextPin);
        verifiedCertificate = certificate;
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        cleanupAbort();
        socket.removeListener('error', fail);
        doorTlsTickets.delete(ticketKey);
        socket.destroy();
        reject(error);
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      // A peer that vanished without a FIN is found by TCP keepalive, not by a read that never ends.
      socket.setKeepAlive(true, DOOR_KEEPALIVE_MS);
      resolve(socket);
    });
  });
}

function validHeaderValue(value: string): boolean {
  return /^[\x20-\x7e]+$/.test(value) && !value.includes('\r') && !value.includes('\n');
}

function encodeHttpChunk(payload: Buffer, finalChunk = false): Buffer {
  if (!payload.length) {
    return finalChunk ? Buffer.from('0\r\n\r\n', 'ascii') : Buffer.alloc(0);
  }
  const head = `${payload.length.toString(16)}\r\n`;
  const tail = finalChunk ? '\r\n0\r\n\r\n' : '\r\n';
  const out = Buffer.allocUnsafe(head.length + payload.length + tail.length);
  out.write(head, 0, 'ascii');
  payload.copy(out, head.length);
  out.write(tail, head.length + payload.length, 'ascii');
  return out;
}

function encodeStartFrame(start: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + start.length);
  out[0] = 1;
  out.writeUInt32BE(start.length, 1);
  start.copy(out, 5);
  return out;
}

function buildRawRequest(options: {
  method: string;
  target: string;
  host: string;
  body?: Buffer;
  authorization?: string;
  idempotencyKey?: string;
  sessionPass?: string;
  upgrade?: boolean;
  contentType?: string;
  chunked?: boolean;
}): Buffer {
  const body = options.body ?? Buffer.alloc(0);
  if (
    !/^[A-Z]+$/.test(options.method) ||
    !options.target.startsWith('/') ||
    !validHeaderValue(options.target) ||
    !validHeaderValue(options.host) ||
    (options.authorization !== undefined && !validHeaderValue(options.authorization)) ||
    (options.idempotencyKey !== undefined && !validHeaderValue(options.idempotencyKey)) ||
    (options.sessionPass !== undefined && !validHeaderValue(options.sessionPass))
  ) {
    throw safeError('Amber request contains an invalid HTTP value');
  }
  const lines = [
    `${options.method} ${options.target} HTTP/1.1`,
    `Host: ${options.host}`,
    'Accept: application/json',
    'Accept-Encoding: identity',
    options.chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${body.length}`,
  ];
  if (options.chunked || body.length || ['POST', 'PUT', 'PATCH'].includes(options.method)) {
    lines.push(`Content-Type: ${options.contentType ?? 'application/json'}`);
  }
  if (options.upgrade) {
    lines.push('Connection: Upgrade', 'Upgrade: amber-frames');
  } else {
    lines.push('Connection: keep-alive');
    if (options.idempotencyKey) lines.push(`Idempotency-Key: ${options.idempotencyKey}`);
    if (options.sessionPass) lines.push(`X-Amber-Session-Pass: ${options.sessionPass}`);
  }
  if (options.authorization) lines.push(`Authorization: ${options.authorization}`);
  const payload = options.chunked ? encodeHttpChunk(body) : body;
  return Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'ascii'), payload]);
}

function parseResponseHead(raw: Buffer): Pick<HttpReply, 'httpVersion' | 'status' | 'headers'> {
  const lines = raw.toString('latin1').split('\r\n');
  const match = /^HTTP\/(1\.[01]) (\d{3})(?: |$)/.exec(lines.shift() ?? '');
  if (!match) throw safeError('Amber Door returned a malformed HTTP response');
  const headers: Record<string, string[]> = {};
  for (const line of lines) {
    const at = line.indexOf(':');
    if (at < 1) throw safeError('Amber Door returned a malformed HTTP response');
    const name = line.slice(0, at).toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) throw safeError('Amber Door returned a malformed HTTP response');
    (headers[name] ??= []).push(line.slice(at + 1).trim());
  }
  return { httpVersion: match[1] === '1.1' ? '1.1' : '1.0', status: Number(match[2]), headers };
}

function decodeChunked(data: Buffer): { body: Buffer; consumed: number } | undefined {
  let offset = 0;
  const pieces: Buffer[] = [];
  let total = 0;
  for (;;) {
    const end = data.indexOf('\r\n', offset, 'ascii');
    if (end < 0) return undefined;
    const sizeText = data.toString('ascii', offset, end).split(';', 1)[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeText)) throw safeError('Amber Door returned malformed chunked data');
    const size = Number.parseInt(sizeText, 16);
    offset = end + 2;
    if (size === 0) {
      if (data.length < offset + 2) return undefined;
      if (data.subarray(offset, offset + 2).equals(Buffer.from('\r\n'))) return { body: Buffer.concat(pieces), consumed: offset + 2 };
      const trailerEnd = data.indexOf('\r\n\r\n', offset, 'ascii');
      if (trailerEnd < 0) return undefined;
      return { body: Buffer.concat(pieces), consumed: trailerEnd + 4 };
    }
    if (!Number.isSafeInteger(size) || total + size > MAX_RESPONSE_BYTES) throw safeError('Amber Door response is too large');
    if (data.length < offset + size + 2) return undefined;
    pieces.push(data.subarray(offset, offset + size));
    total += size;
    offset += size;
    if (!data.subarray(offset, offset + 2).equals(Buffer.from('\r\n'))) {
      throw safeError('Amber Door returned malformed chunked data');
    }
    offset += 2;
  }
}

function rawExchange(
  socket: tls.TLSSocket,
  request: Buffer,
  timeoutMs: number,
  signal?: AbortSignal,
  framesAnswer = false,
): Promise<HttpReply> {
  if (signal?.aborted) {
    socket.destroy();
    return Promise.reject(safeError('Amber Door request aborted'));
  }
  if (timeoutMs <= 0) {
    socket.destroy();
    return Promise.reject(safeError('Amber Door request timed out'));
  }
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let headEnd = -1;
    let parsed: ReturnType<typeof parseResponseHead> | undefined;
    let settled = false;
    const onAbort = () => {
      socket.destroy();
      finish(safeError('Amber Door request aborted'));
    };
    const timer = setTimeout(() => finish(safeError('Amber Door request timed out')), timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (error?: Error, reply?: HttpReply) => {
      if (settled) return;
      settled = true;
      if (reply) socket.pause();
      cleanup();
      if (error) reject(error);
      else resolve(reply!);
    };
    const tryFinish = () => {
      if (headEnd < 0) {
        headEnd = buffer.indexOf('\r\n\r\n');
        if (headEnd < 0) {
          if (buffer.length > 16 * 1024) finish(safeError('Amber Door response headers are too large'));
          return;
        }
        parsed = parseResponseHead(buffer.subarray(0, headEnd));
      }
      const bodyStart = headEnd + 4;
      const rest = buffer.subarray(bodyStart);
      if (parsed!.status === 101) {
        const upgrades = parsed!.headers.upgrade?.flatMap((value) => value.toLowerCase().split(',').map((item) => item.trim())) ?? [];
        if (!upgrades.includes('amber-frames')) {
          finish(safeError('Amber Door switched to an unexpected protocol'));
          return;
        }
        finish(undefined, { ...parsed!, body: Buffer.alloc(0), earlyBytes: Buffer.from(rest) });
        return;
      }
      if ((parsed!.status >= 100 && parsed!.status < 200) || parsed!.status === 204 || parsed!.status === 304) {
        finish(undefined, { ...parsed!, body: Buffer.alloc(0), earlyBytes: Buffer.from(rest) });
        return;
      }
      // A stream's frames come in the answer's body as they are made, so the head is the whole reply here.
      if (framesAnswer && parsed!.status === 200 && hasFramesType(parsed!.headers)) {
        finish(undefined, { ...parsed!, body: Buffer.alloc(0), earlyBytes: Buffer.from(rest) });
        return;
      }
      const transfer = parsed!.headers['transfer-encoding'];
      if (transfer?.some((value) => value.toLowerCase().split(',').map((item) => item.trim()).includes('chunked'))) {
        const decoded = decodeChunked(rest);
        if (decoded) finish(undefined, { ...parsed!, body: decoded.body, earlyBytes: Buffer.from(rest.subarray(decoded.consumed)) });
        return;
      }
      const lengths = parsed!.headers['content-length'];
      if (lengths) {
        if (lengths.length !== 1 || !/^\d+$/.test(lengths[0])) {
          finish(safeError('Amber Door returned an invalid content length'));
          return;
        }
        const length = Number(lengths[0]);
        if (length > MAX_RESPONSE_BYTES) {
          finish(safeError('Amber Door response is too large'));
          return;
        }
        if (rest.length >= length) {
          finish(undefined, {
            ...parsed!,
            body: Buffer.from(rest.subarray(0, length)),
            earlyBytes: Buffer.from(rest.subarray(length)),
          });
        }
      }
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_RESPONSE_BYTES + 16 * 1024) finish(safeError('Amber Door response is too large'));
      else {
        try {
          tryFinish();
        } catch (error) {
          finish(error as Error);
        }
      }
    };
    // `no_reply`: the connection ended before any byte of a reply, so a pooled socket that went stale can be redialled.
    const unanswered = () => (buffer.length === 0 ? 'no_reply' : undefined);
    const onError = () => finish(safeError('Amber Door connection failed', undefined, unanswered()));
    const onClose = () => {
      if (settled) return;
      if (parsed && !parsed.headers['content-length'] && !parsed.headers['transfer-encoding']) {
        const body = buffer.subarray(headEnd + 4);
        finish(undefined, { ...parsed, body: Buffer.from(body), earlyBytes: Buffer.alloc(0) });
      } else {
        finish(safeError('Amber Door connection closed before its response completed', undefined, unanswered()));
      }
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.write(request, (error) => {
      if (error) finish(safeError('Amber Door connection failed', undefined, unanswered()));
    });
    if (!settled) socket.resume();
  });
}

function jsonObject(body: Buffer, source: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed as Record<string, unknown>;
  } catch {
    throw safeError(`${source} returned invalid JSON`);
  }
}

function responseCode(reply: HttpReply): string {
  try {
    const parsed = jsonObject(reply.body, 'Amber Door');
    const error = parsed.error;
    return normalizeErrorCode(error && typeof error === 'object'
      ? (error as Record<string, unknown>).code
      : undefined);
  } catch {
    return 'internal';
  }
}

function isMoved(reply: HttpReply): boolean {
  return reply.status === 409 && responseCode(reply) === 'moved';
}

function canKeepHttpReply(reply: HttpReply): boolean {
  return reply.httpVersion === '1.1'
    && reply.status >= 200
    && reply.status < 300
    && reply.earlyBytes.length === 0
    && !reply.headers.connection?.some((value) => value.split(',').some((word) => word.trim().toLowerCase() === 'close'));
}

function doorReplyError(reply: HttpReply): Error & { status?: number; code?: string } {
  const code = responseCode(reply);
  return safeError(`Amber Door request failed (${reply.status}, ${code})`, reply.status, code);
}

function hasFramesType(headers: Record<string, string[]>): boolean {
  return headers['content-type']?.some((value) => value.split(';', 1)[0].trim().toLowerCase() === FRAMES_TYPE) ?? false;
}

function isChunked(headers: Record<string, string[]>): boolean {
  return headers['transfer-encoding']?.some((value) => value.toLowerCase().split(',').map((item) => item.trim()).includes('chunked')) ?? false;
}

/** Whether the Door keeps the connection after this reply, apart from what its body leaves on the socket. */
function keepsConnection(reply: HttpReply): boolean {
  return reply.httpVersion === '1.1'
    && !reply.headers.connection?.some((value) => value.split(',').some((word) => word.trim().toLowerCase() === 'close'));
}

/** The size of a stream's frames in one request body, or `undefined` when they do not fit in the Door's body limit. */
function framedSize(start: Buffer, input?: Buffer): number | undefined {
  const length = input?.length ?? 0;
  const size = 5 + start.length + length + 5 * Math.ceil(length / MAX_FRAME_BYTES) + INPUT_END.length;
  return start.length > MAX_FRAME_BYTES || size > DOOR_BODY_BYTES ? undefined : size;
}

/**
 * A stream's frames as one request body (PLC-22): the start, the input, and the end of the input. `undefined` when
 * they do not fit in the Door's body limit, so the stream switches to frames as before.
 */
function framesInBody(start: Buffer, input?: Buffer): Buffer | undefined {
  const data = input ?? Buffer.alloc(0);
  const size = framedSize(start, data);
  if (size === undefined) return undefined;
  const out = Buffer.allocUnsafe(size);
  out[0] = 1;
  out.writeUInt32BE(start.length, 1);
  start.copy(out, 5);
  let at = 5 + start.length;
  for (let from = 0; from < data.length; from += MAX_FRAME_BYTES) {
    const piece = data.subarray(from, from + MAX_FRAME_BYTES);
    out[at] = 2;
    out.writeUInt32BE(piece.length, at + 1);
    piece.copy(out, at + 5);
    at += 5 + piece.length;
  }
  INPUT_END.copy(out, at);
  return out;
}

/**
 * The most bytes that one frame of a copy packed with zstd carries once unpacked: one less than a frame, so that the same
 * bytes sent as they are still fit behind their mode byte (copy_zstd).
 */
const MAX_ZSTD_PLAIN = MAX_FRAME_BYTES - 1;
/** The mode byte before each non-empty frame of a packed copy: the bytes as they are, or one zstd frame of them. */
const ZSTD_RAW = 0x00;
const ZSTD_PACKED = 0x01;
/** The largest zstd window that a packed frame may ask for: 64 KiB, so windowLog 16. */
const ZSTD_MAX_WINDOW = 64 * 1024;
const ZSTD_MAGIC = 0xfd2fb528;

type ZstdCall = (data: Buffer, options: { params: Record<number, number>; maxOutputLength?: number }) => Buffer;

/** A copy's frames packed with zstd, as the host's relay packs and unpacks them (copy_zstd). */
export interface ZstdCodec {
  /** 1 to 65,535 bytes as the payload of one frame: one zstd frame behind 0x01 when that is smaller, else 0x00 and the bytes. */
  pack(plain: Buffer): Buffer;
  /** The bytes that a packed payload carries, or `undefined` when the payload breaks the rules. */
  unpack(payload: Buffer): Buffer | undefined;
}

/**
 * zstd from `node:zlib`, found at run time: Node 22.15 and later has it, and the types this package builds with do not
 * name it. `undefined` when the Node that runs lacks any part of it: copies then go as they are.
 */
export function zstdCodec(lib: object): ZstdCodec | undefined {
  const compress: unknown = 'zstdCompressSync' in lib ? lib.zstdCompressSync : undefined;
  const decompress: unknown = 'zstdDecompressSync' in lib ? lib.zstdDecompressSync : undefined;
  const constants: unknown = 'constants' in lib ? lib.constants : undefined;
  if (typeof compress !== 'function' || typeof decompress !== 'function' || !constants || typeof constants !== 'object') {
    return undefined;
  }
  const named = (name: string): number | undefined => {
    const value = name in constants ? (constants as Record<string, unknown>)[name] : undefined;
    return typeof value === 'number' ? value : undefined;
  };
  const level = named('ZSTD_c_compressionLevel');
  const windowLog = named('ZSTD_c_windowLog');
  const windowLogMax = named('ZSTD_d_windowLogMax');
  if (level === undefined || windowLog === undefined || windowLogMax === undefined) return undefined;
  const squeeze = compress as ZstdCall;
  const unsqueeze = decompress as ZstdCall;
  const packParams = { [level]: 1, [windowLog]: 16 };
  const unpackParams = { [windowLogMax]: 16 };
  return {
    pack(plain) {
      // The output may take one byte less than the bytes as they are would: a slice that packs no smaller fails fast.
      if (plain.length >= 3) {
        try {
          const squeezed = squeeze(plain, { params: packParams, maxOutputLength: plain.length - 2 });
          if (1 + squeezed.length < plain.length) return Buffer.concat([Buffer.from([ZSTD_PACKED]), squeezed]);
        } catch {
          // It packs no smaller: it goes as it is.
        }
      }
      return Buffer.concat([Buffer.from([ZSTD_RAW]), plain]);
    },
    unpack(payload) {
      const rest = payload.subarray(1);
      if (rest.length === 0) return undefined;
      if (payload[0] === ZSTD_RAW) return rest.length <= MAX_ZSTD_PLAIN ? rest : undefined;
      // One zstd frame and nothing after it: a decoder would also read a second frame, or stop at bytes that follow.
      if (payload[0] !== ZSTD_PACKED || zstdFrameSize(rest) !== rest.length) return undefined;
      let plain: Buffer;
      try {
        plain = unsqueeze(rest, { params: unpackParams, maxOutputLength: MAX_ZSTD_PLAIN });
      } catch {
        return undefined;
      }
      return plain.length >= 1 && plain.length <= MAX_ZSTD_PLAIN ? plain : undefined;
    },
  };
}

/**
 * The size of the zstd frame at the start of `bytes`, read from its header and its blocks, when it asks for a window of
 * at most 64 KiB and needs no dictionary. A frame in one segment has no window of its own: its content is its window,
 * and the decoder's output limit holds that to 65,535 bytes.
 */
function zstdFrameSize(bytes: Buffer): number | undefined {
  if (bytes.length < 6 || bytes.readUInt32LE(0) !== ZSTD_MAGIC) return undefined;
  const descriptor = bytes[4];
  if ((descriptor & 0x0b) !== 0) return undefined;
  const single = (descriptor & 0x20) !== 0;
  let at = 5;
  if (!single) {
    const window = bytes[at];
    const base = 2 ** (10 + (window >> 3));
    if (base + (base / 8) * (window & 7) > ZSTD_MAX_WINDOW) return undefined;
    at += 1;
  }
  at += [single ? 1 : 0, 2, 4, 8][descriptor >> 6];
  for (;;) {
    if (at + 3 > bytes.length) return undefined;
    const block = bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
    const type = (block >> 1) & 3;
    if (type === 3) return undefined;
    at += 3 + (type === 1 ? 1 : block >>> 3);
    if (block & 1) break;
  }
  if (descriptor & 0x04) at += 4;
  return at <= bytes.length ? at : undefined;
}

/** The zstd of the Node that runs, when it has one. */
const NODE_ZSTD = zstdCodec(zlib);

const ZSTD_WORKER_COUNT = 2;
const ZSTD_BATCH_SLICES = 8;
const ZSTD_PIPELINE_BATCHES = 4;

const ZSTD_WORKER_SCRIPT = `
Promise.all([import('node:worker_threads'), import('node:zlib')]).then(([{ parentPort }, zlib]) => {
  if (!parentPort) return;
  const SLICE = ${MAX_ZSTD_PLAIN};
  const params = {
    [zlib.constants.ZSTD_c_compressionLevel]: 1,
    [zlib.constants.ZSTD_c_windowLog]: 16,
  };
  parentPort.on('message', ({ id, ab }) => {
    const buf = Buffer.from(ab);
    const slices = Math.ceil(buf.length / SLICE);
    const outAb = new ArrayBuffer(slices * (6 + SLICE));
    const out = Buffer.from(outAb);
    let pos = 0;
    for (let i = 0; i < slices; i += 1) {
      const plain = buf.subarray(i * SLICE, (i + 1) * SLICE);
      let packed = null;
      if (plain.length >= 3) {
        try {
          const sq = zlib.zstdCompressSync(plain, { params, maxOutputLength: plain.length - 2 });
          if (1 + sq.length < plain.length) packed = sq;
        } catch {}
      }
      const payloadLen = 1 + (packed ? packed.length : plain.length);
      out[pos] = 2;
      out.writeUInt32BE(payloadLen, pos + 1);
      out[pos + 5] = packed ? 1 : 0;
      if (packed) packed.copy(out, pos + 6);
      else plain.copy(out, pos + 6);
      pos += 5 + payloadLen;
    }
    parentPort.postMessage({ id, ab: outAb, len: pos }, [outAb]);
  });
});
`;

interface ZstdWorkerSlot {
  worker: Worker;
  pending: Map<number, { resolve: (framed: Buffer) => void; reject: (error: Error) => void }>;
  alive: boolean;
}

class ZstdWorkerPool {
  #slots: ZstdWorkerSlot[] | undefined;
  #disabled = false;
  #nextId = 1;
  #turn = 0;

  private ensureSlots(): ZstdWorkerSlot[] | undefined {
    if (this.#disabled || !NODE_ZSTD) return undefined;
    if (this.#slots && this.#slots.every((slot) => slot.alive)) return this.#slots;
    try {
      const created: ZstdWorkerSlot[] = [];
      for (let i = 0; i < ZSTD_WORKER_COUNT; i += 1) {
        const existing = this.#slots?.[i];
        if (existing?.alive) {
          created.push(existing);
          continue;
        }
        const worker = new Worker(ZSTD_WORKER_SCRIPT, { eval: true });
        const slot: ZstdWorkerSlot = { worker, pending: new Map(), alive: true };
        const failAll = (reason: Error) => {
          slot.alive = false;
          const entries = [...slot.pending.values()];
          slot.pending.clear();
          worker.unref();
          for (const entry of entries) entry.reject(reason);
        };
        worker.on('message', ({ id, ab, len }: { id: number; ab: ArrayBuffer; len: number }) => {
          const waiter = slot.pending.get(id);
          if (!waiter) return;
          slot.pending.delete(id);
          if (slot.pending.size === 0) worker.unref();
          waiter.resolve(Buffer.from(ab, 0, len));
        });
        worker.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))));
        worker.on('exit', () => failAll(new Error('zstd worker exited')));
        worker.unref();
        created.push(slot);
      }
      this.#slots = created;
      return created;
    } catch {
      this.#disabled = true;
      return undefined;
    }
  }

  packBatch(ab: ArrayBuffer): Promise<Buffer> | undefined {
    const slots = this.ensureSlots();
    if (!slots) return undefined;
    const slot = slots[this.#turn++ % slots.length]!;
    const id = this.#nextId++;
    return new Promise<Buffer>((resolve, reject) => {
      if (slot.pending.size === 0) slot.worker.ref();
      slot.pending.set(id, { resolve, reject });
      try {
        slot.worker.postMessage({ id, ab }, [ab]);
      } catch (error) {
        slot.pending.delete(id);
        if (slot.pending.size === 0) slot.worker.unref();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}

const ZSTD_POOL = new ZstdWorkerPool();

/**
 * A copy's input packed for a Door that takes zstd (copy_zstd), in slices of 65,535 bytes. The first slices are packed
 * as it is made, up to the Door's body limit: an input that packs that small goes in one request body (PLC-22). Larger
 * inputs pipeline multi-slice batches across the 2-worker zstd thread pool while the network carries prior batches.
 */
class PackedInput {
  readonly data: Buffer;
  readonly start: Buffer;
  readonly slices: number;
  /** The size of the stream's frames in one request body, or `undefined` when they do not fit in the Door's body limit. */
  readonly bodySize: number | undefined;
  readonly usesWorkerPool: boolean;
  readonly #codec: ZstdCodec;
  readonly #early: Buffer[] = [];
  readonly #hash = createHash('sha256');
  readonly #earlyHash: ReturnType<typeof createHash>;
  #last: { index: number; payload: Buffer } | undefined;
  #sent = 0;
  #streamDigest: string | undefined;

  constructor(data: Buffer, codec: ZstdCodec, start: Buffer) {
    this.data = data;
    this.start = start;
    this.#codec = codec;
    this.usesWorkerPool = codec === NODE_ZSTD;
    this.slices = Math.ceil(data.length / MAX_ZSTD_PLAIN);
    let size = 5 + start.length + INPUT_END.length;
    while (this.#early.length < this.slices && size <= DOOR_BODY_BYTES) {
      const payload = this.pack(this.#early.length);
      this.#early.push(payload);
      size += 5 + payload.length;
    }
    this.#earlyHash = this.#hash.copy();
    this.bodySize = this.#early.length === this.slices && size <= DOOR_BODY_BYTES && start.length <= MAX_FRAME_BYTES
      ? size
      : undefined;
  }

  get earlyCount(): number {
    return this.#early.length;
  }

  private pack(index: number): Buffer {
    // Take one snapshot for both the digest and the payload. Only the payload has to survive this call.
    const plain = Buffer.from(this.data.subarray(index * MAX_ZSTD_PLAIN, (index + 1) * MAX_ZSTD_PLAIN));
    const payload = this.#codec.pack(plain);
    this.#hash.update(plain);
    return payload;
  }

  /** The payload of slice `index`: packed already, or packed now. */
  payload(index: number): Buffer {
    const early = this.#early[index];
    if (early) return early;
    if (this.#last?.index !== index) this.#last = { index, payload: this.pack(index) };
    return this.#last.payload;
  }

  /** Packs a snapshotted multi-slice buffer into framed `Frame::Input` bytes on the main thread as a fallback. */
  packFramedFallback(snapshot: Buffer): Buffer {
    const count = Math.ceil(snapshot.length / MAX_ZSTD_PLAIN);
    const pieces: Buffer[] = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const plain = snapshot.subarray(i * MAX_ZSTD_PLAIN, (i + 1) * MAX_ZSTD_PLAIN);
      const payload = this.#codec.pack(plain);
      pieces.push(payload);
      total += 5 + payload.length;
    }
    const out = Buffer.allocUnsafe(total);
    let pos = 0;
    for (const payload of pieces) {
      out[pos] = 2;
      out.writeUInt32BE(payload.length, pos + 1);
      payload.copy(out, pos + 5);
      pos += 5 + payload.length;
    }
    return out;
  }

  /** Encodes the slices already packed in `#early` as `Frame::Input` frames. */
  earlyFramed(): Buffer {
    let bytes = 0;
    for (const payload of this.#early) bytes += 5 + payload.length;
    const out = Buffer.allocUnsafe(bytes);
    let pos = 0;
    for (const payload of this.#early) {
      out[pos] = 2;
      out.writeUInt32BE(payload.length, pos + 1);
      payload.copy(out, pos + 5);
      pos += 5 + payload.length;
    }
    return out;
  }

  beginStreamHash(): ReturnType<typeof createHash> {
    this.#streamDigest = undefined;
    this.#sent = 0;
    return this.#earlyHash.copy();
  }

  commitStreamDigest(digest: string): void {
    this.#streamDigest = digest;
    this.#sent = this.slices;
  }

  /** The stream's frames as one request body: the start, the packed input, and the end of the input. */
  body(): Buffer | undefined {
    if (this.bodySize === undefined) return undefined;
    const out = Buffer.allocUnsafe(this.bodySize);
    out[0] = 1;
    out.writeUInt32BE(this.start.length, 1);
    this.start.copy(out, 5);
    let at = 5 + this.start.length;
    for (const payload of this.#early) {
      out[at] = 2;
      out.writeUInt32BE(payload.length, at + 1);
      payload.copy(out, at + 5);
      at += 5 + payload.length;
    }
    INPUT_END.copy(out, at);
    return out;
  }

  markSent(slices: number): void {
    this.#sent = slices;
  }

  /** A packed slice can be staged ahead of a write. Expose the digest only once every slice was sent. */
  sentSha256(): string | undefined {
    if (this.#streamDigest !== undefined) return this.#streamDigest;
    return this.#sent === this.slices ? this.#hash.digest('hex') : undefined;
  }
}

/**
 * Whether a Door refused a copy's `compression`: a host from before copy_zstd, as after a rollback. It refuses before the
 * copy starts, so the copy can go again as it is.
 */
function refusesCompression(reply: HttpReply): boolean {
  if (reply.status !== 400 || responseCode(reply) !== 'usage') return false;
  const error = jsonObject(reply.body, 'Amber Door').error as Record<string, unknown>;
  return typeof error.message === 'string' && error.message.includes('does not take "compression"');
}

/** The `data` of a Door's JSON answer, or `undefined` when it has none. */
function answerData(reply: HttpReply): unknown {
  try {
    return jsonObject(reply.body, 'Amber Door').data;
  } catch {
    return undefined;
  }
}

/**
 * When a session pass stops being good to spend, in ms: the site's `session_pass_expires_at` when it gives one, else
 * the pass's life from now, less a margin for clock skew, and never past the placement's own expiry.
 */
function seedExpiry(placement: PlacementAnswer, expiresAt: unknown): number {
  const own = typeof expiresAt === 'number' && Number.isFinite(expiresAt)
    ? (expiresAt - SESSION_PASS_SKEW_SECS) * 1_000
    : Date.now() + (SESSION_PASS_LIFE_SECS - SESSION_PASS_SKEW_SECS) * 1_000;
  return Math.min(own, placement.exp * 1_000);
}

/**
 * Hands `sent` each input frame's payload in `framed`, from the frame at `at` up to the first frame that is not input,
 * with where the payload starts in the input.
 */
function eachInputPiece(framed: Buffer, at: number, from: number, sent: (piece: Buffer, from: number) => void): void {
  while (at + 5 <= framed.length && framed[at] === 2) {
    const length = framed.readUInt32BE(at + 1);
    sent(framed.subarray(at + 5, at + 5 + length), from);
    from += length;
    at += 5 + length;
  }
}

/**
 * Whether the reply comes from a Door older than PLC-22. Such a Door passes frames in a body on as a plain request, and
 * the service answers that the operation streams frames, before it does anything.
 */
function asksForSwitch(reply: HttpReply): boolean {
  if (reply.status !== 400 || responseCode(reply) !== 'usage') return false;
  const error = jsonObject(reply.body, 'Amber Door').error as Record<string, unknown>;
  return typeof error.message === 'string' && error.message.includes('streams frames');
}

/**
 * Whether a Door refused a chunked or >64 KiB `Content-Type: application/x-amber-frames` POST before starting the
 * stream (a pre-HOST-F Door rejecting `Transfer-Encoding` with 400 or body size with 413, or a pre-PLC-22 Door).
 */
function refusesChunkedFrames(reply: HttpReply): boolean {
  if (reply.status === 413 || reply.status === 501) return true;
  if (asksForSwitch(reply)) return true;
  if (reply.status !== 400 || responseCode(reply) !== 'usage') return false;
  const error = jsonObject(reply.body, 'Amber Door').error as Record<string, unknown>;
  return typeof error.message === 'string'
    && (
      error.message.includes('Transfer-Encoding')
      || error.message.includes('Content-Length')
      || /body is over \d+ bytes/i.test(error.message)
    );
}

/** Takes a chunked body as it arrives and gives back its bytes. `done` once the last chunk and its trailers came. */
class ChunkedReader {
  #pending = Buffer.alloc(0);
  #state: 'size' | 'data' | 'crlf' | 'trailer' | 'done' = 'size';
  #left = 0;

  get done(): boolean {
    return this.#state === 'done';
  }

  /** Bytes that came after the last chunk. A connection with any is not used again. */
  get extra(): number {
    return this.#state === 'done' ? this.#pending.length : 0;
  }

  push(chunk: Buffer): Buffer[] {
    const data = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    const out: Buffer[] = [];
    let at = 0;
    while (at < data.length && this.#state !== 'done') {
      if (this.#state === 'data') {
        const take = Math.min(this.#left, data.length - at);
        out.push(data.subarray(at, at + take));
        at += take;
        this.#left -= take;
        if (this.#left === 0) this.#state = 'crlf';
      } else if (this.#state === 'crlf') {
        if (data.length - at < 2) break;
        if (data[at] !== 13 || data[at + 1] !== 10) throw safeError('Amber Door returned malformed chunked data');
        at += 2;
        this.#state = 'size';
      } else {
        const end = data.indexOf('\r\n', at, 'ascii');
        if (end < 0) {
          if (data.length - at > 4_096) throw safeError('Amber Door returned malformed chunked data');
          break;
        }
        const line = data.toString('ascii', at, end);
        at = end + 2;
        if (this.#state === 'trailer') {
          if (!line) this.#state = 'done';
          continue;
        }
        const size = line.split(';', 1)[0].trim();
        if (!/^[0-9a-fA-F]{1,8}$/.test(size)) throw safeError('Amber Door returned malformed chunked data');
        this.#left = Number.parseInt(size, 16);
        this.#state = this.#left === 0 ? 'trailer' : 'data';
      }
    }
    this.#pending = at < data.length ? Buffer.from(data.subarray(at)) : Buffer.alloc(0);
    return out;
  }
}

class FrameDecoder {
  #chunks: Buffer[] = [];
  #head = 0;
  #headOffset = 0;
  #available = 0;
  readonly #header = Buffer.allocUnsafe(5);

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.#chunks.push(chunk);
    this.#available += chunk.length;
  }

  private compact(): void {
    if (this.#head > 32 && this.#head * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#head);
      this.#head = 0;
    }
  }

  private peekHeader(): { kind: number; length: number } {
    const first = this.#chunks[this.#head];
    if (first.length - this.#headOffset >= 5) {
      return {
        kind: first[this.#headOffset],
        length: first.readUInt32BE(this.#headOffset + 1),
      };
    }
    let copied = 0;
    let idx = this.#head;
    let off = this.#headOffset;
    while (copied < 5) {
      const buf = this.#chunks[idx];
      const take = Math.min(5 - copied, buf.length - off);
      buf.copy(this.#header, copied, off, off + take);
      copied += take;
      idx += 1;
      off = 0;
    }
    return { kind: this.#header[0], length: this.#header.readUInt32BE(1) };
  }

  private skip(count: number): void {
    let rem = count;
    while (rem > 0) {
      const buf = this.#chunks[this.#head];
      const avail = buf.length - this.#headOffset;
      if (rem < avail) {
        this.#headOffset += rem;
        this.#available -= rem;
        return;
      }
      rem -= avail;
      this.#available -= avail;
      this.#head += 1;
      this.#headOffset = 0;
    }
    this.compact();
  }

  private readBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    const first = this.#chunks[this.#head];
    if (first.length - this.#headOffset >= count) {
      const start = this.#headOffset;
      const out = first.subarray(start, start + count);
      this.#headOffset += count;
      this.#available -= count;
      if (this.#headOffset === first.length) {
        this.#head += 1;
        this.#headOffset = 0;
        this.compact();
      }
      return out;
    }
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    while (copied < count) {
      const buf = this.#chunks[this.#head];
      const avail = buf.length - this.#headOffset;
      const take = Math.min(count - copied, avail);
      buf.copy(out, copied, this.#headOffset, this.#headOffset + take);
      copied += take;
      this.#headOffset += take;
      this.#available -= take;
      if (this.#headOffset === buf.length) {
        this.#head += 1;
        this.#headOffset = 0;
      }
    }
    this.compact();
    return out;
  }

  next(): { kind: number; payload: Buffer } | null {
    if (this.#available < 5) return null;
    const { kind, length } = this.peekHeader();
    if (length > MAX_FRAME_BYTES) {
      throw safeError('Amber frame stream sent an oversized frame');
    }
    if (this.#available < 5 + length) return null;
    this.skip(5);
    return { kind, payload: this.readBytes(length) };
  }
}

function endFrameError(end: Record<string, unknown>): Error | undefined {
  const raw = end.error;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const code = normalizeErrorCode((raw as Record<string, unknown>).code);
  return safeError(`Amber sandbox operation failed (${code})`, 502, code);
}

interface FrameStreamOptions {
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Drops the stream after this long with no bytes from the sandbox. Keepalive frames count. */
  stallTimeoutMs?: number;
  /** Resolves with an End frame that reports an error, so the caller can read its code. */
  keepEndError?: boolean;
  /** Hands stdout only to onStdout, so a large download is not held twice. */
  discardStdout?: boolean;
  /**
   * Called with each piece of the input, after the piece went to the socket in the bytes that carried it, so that a
   * caller can hash what went to the Door. `from` is where the piece starts in the input. A piece at 0 starts the input
   * again, as on a second attempt after a session was refreshed.
   */
  onInputSent?: (piece: Buffer, from: number) => void;
  /** Unpacks each non-empty stdout frame of a copy out that asked for zstd. `undefined` ends the stream as a fault. */
  unpackStdout?: (payload: Buffer) => Buffer | undefined;
}

interface FrameStreamResult {
  end: Record<string, unknown>;
  stdout: Buffer;
  stderr: Buffer;
  /** The local digest of the file bytes sent in packed frames. */
  inputSha256?: string;
  /** The stream came in an answer's body that ended whole, so its connection can serve the next request (PLC-22). */
  reusable: boolean;
}

function wrapRequestFrames(frames: Buffer, isFinal: boolean, chunkedRequest: boolean): Buffer {
  if (!chunkedRequest) {
    if (!isFinal) return frames;
    const out = Buffer.allocUnsafe(frames.length + INPUT_END.length);
    frames.copy(out, 0);
    INPUT_END.copy(out, frames.length);
    return out;
  }
  const payloadLen = frames.length + (isFinal ? INPUT_END.length : 0);
  if (payloadLen === 0) return Buffer.from('0\r\n\r\n', 'ascii');
  const head = `${payloadLen.toString(16)}\r\n`;
  const tail = isFinal ? '\r\n0\r\n\r\n' : '\r\n';
  const out = Buffer.allocUnsafe(head.length + payloadLen + tail.length);
  out.write(head, 0, 'ascii');
  frames.copy(out, head.length);
  if (isFinal) INPUT_END.copy(out, head.length + frames.length);
  out.write(tail, head.length + payloadLen, 'ascii');
  return out;
}

/**
 * Reads a stream's frames from `socket`. With `answer`, they come in the chunked body of a `200` (PLC-22); when
 * `answer.chunkedRequest` is true, the caller's input frames stream out in the chunked request body on the same
 * keep-alive connection.
 */
function runFrameStream(
  socket: tls.TLSSocket,
  earlyBytes: Buffer,
  input: Buffer | PackedInput | undefined,
  timeoutMs: number | null,
  callbacks: FrameStreamOptions = {},
  answer?: { keep: boolean; chunkedRequest?: boolean },
): Promise<FrameStreamResult> {
  return new Promise((resolve, reject) => {
    const decoder = new FrameDecoder();
    const chunked = answer ? new ChunkedReader() : undefined;
    const chunkedRequest = answer?.chunkedRequest === true;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let requestDone = !chunkedRequest;
    let ended: Record<string, unknown> | undefined;
    let endWait: ReturnType<typeof setTimeout> | undefined;
    let onDrain: (() => void) | undefined;
    const timer = timeoutMs === null
      ? undefined
      : setTimeout(() => finish(safeError('Amber frame stream timed out')), timeoutMs);
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      if (callbacks.stallTimeoutMs === undefined) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(
        () => finish(safeError('Amber frame stream stalled with no frames from the sandbox', undefined, 'stream_stalled')),
        callbacks.stallTimeoutMs,
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(stallTimer);
      clearTimeout(endWait);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (onDrain) {
        socket.removeListener('drain', onDrain);
        onDrain = undefined;
      }
    };
    const finish = (
      error?: Error,
      end?: Record<string, unknown>,
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      const reusable = requestDone && answer?.keep === true && chunked!.done && chunked!.extra === 0;
      if (error) reject(error);
      else resolve({
        end: end!,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        inputSha256: input instanceof PackedInput ? input.sentSha256() : undefined,
        reusable,
      });
    };
    const endWith = (end: Record<string, unknown>) => finish(callbacks.keepEndError ? undefined : endFrameError(end), end);
    // In an answer's body, the End frame comes before the last chunk: wait a moment for it, to keep the connection.
    const endStream = (end: Record<string, unknown>) => {
      if (chunked && !chunked.done) {
        ended = end;
        endWait ??= setTimeout(() => endWith(end), ANSWER_END_WAIT_MS);
        return;
      }
      endWith(end);
    };
    const take = (bytes: Buffer): boolean => {
      if (!chunked) {
        decoder.push(bytes);
        return true;
      }
      try {
        for (const piece of chunked.push(bytes)) decoder.push(piece);
      } catch (error) {
        finish(error as Error);
        return false;
      }
      return true;
    };
    // A caller's output callback that throws ends the stream with its error, never as an uncaught exception.
    const deliver = (callback: ((chunk: Buffer) => void) | undefined, payload: Buffer): boolean => {
      if (!callback) return true;
      try {
        callback(payload);
        return true;
      } catch (thrown) {
        if (!settled) {
          settled = true;
          cleanup();
          socket.destroy();
          reject(thrown);
        }
        return false;
      }
    };
    const drain = () => {
      while (!settled) {
        let parsed: { kind: number; payload: Buffer } | null;
        try {
          parsed = decoder.next();
        } catch (error) {
          finish(error as Error);
          return;
        }
        if (!parsed) return;
        const { kind, payload } = parsed;
        if (kind === 4) {
          if (payload.length) {
            // A packed frame that breaks the rules is never taken as the file's bytes.
            const plain = callbacks.unpackStdout ? callbacks.unpackStdout(payload) : payload;
            if (!plain) {
              finish(safeError('Amber copy-out sent a packed frame that breaks the rules', undefined, 'protocol'));
              return;
            }
            if (!callbacks.discardStdout) stdout.push(plain);
            if (!deliver(callbacks.onStdout, plain)) return;
          }
        } else if (kind === 5) {
          if (payload.length) {
            stderr.push(payload);
            if (!deliver(callbacks.onStderr, payload)) return;
          }
        } else if (kind === 6) {
          let end: Record<string, unknown>;
          try {
            end = jsonObject(payload, 'Amber End frame');
          } catch (error) {
            finish(error as Error);
            return;
          }
          endStream(end);
          return;
        } else {
          finish(safeError('Amber frame stream sent an unexpected frame kind'));
          return;
        }
      }
    };
    const writeBatchedInput = (data: Buffer) => {
      let offset = 0;
      const pump = () => {
        onDrain = undefined;
        while (!settled && !socket.destroyed && offset < data.length) {
          let batchEnd = offset;
          let batchBytes = 0;
          while (batchEnd < data.length) {
            const frameLen = Math.min(MAX_FRAME_BYTES, data.length - batchEnd);
            const encodedLen = 5 + frameLen;
            if (batchBytes > 0 && batchBytes + encodedLen > WRITE_BATCH_BYTES) break;
            batchBytes += encodedLen;
            batchEnd += frameLen;
          }
          const isFinal = batchEnd >= data.length;
          const payloadBytes = batchBytes + (isFinal ? INPUT_END.length : 0);
          const chunkHead = chunkedRequest ? `${payloadBytes.toString(16)}\r\n` : '';
          const chunkTail = chunkedRequest ? (isFinal ? '\r\n0\r\n\r\n' : '\r\n') : '';
          const out = Buffer.allocUnsafe(chunkHead.length + payloadBytes + chunkTail.length);
          if (chunkHead) out.write(chunkHead, 0, 'ascii');
          let pos = chunkHead.length;
          for (let at = offset; at < batchEnd; at += MAX_FRAME_BYTES) {
            const frameLen = Math.min(MAX_FRAME_BYTES, batchEnd - at);
            out[pos] = 2;
            out.writeUInt32BE(frameLen, pos + 1);
            data.copy(out, pos + 5, at, at + frameLen);
            pos += 5 + frameLen;
          }
          if (isFinal) INPUT_END.copy(out, pos);
          if (chunkTail) out.write(chunkTail, chunkHead.length + payloadBytes, 'ascii');
          const batchStart = offset;
          offset = batchEnd;
          if (isFinal) requestDone = true;
          const ok = socket.write(out);
          // The pieces are read from `out`, which nothing changes after the write: so they are the bytes that went.
          if (callbacks.onInputSent) eachInputPiece(out, chunkHead.length, batchStart, callbacks.onInputSent);
          if (!ok && !isFinal) {
            onDrain = pump;
            socket.once('drain', pump);
            return;
          }
        }
      };
      pump();
    };
    const writePackedInputSync = (packed: PackedInput) => {
      let index = 0;
      const pump = () => {
        onDrain = undefined;
        while (!settled && !socket.destroyed && index < packed.slices) {
          const batch: Buffer[] = [];
          let batchBytes = 0;
          while (index < packed.slices) {
            const payload = packed.payload(index);
            if (batch.length && batchBytes + 5 + payload.length > WRITE_BATCH_BYTES) break;
            batch.push(payload);
            batchBytes += 5 + payload.length;
            index += 1;
          }
          const isFinal = index >= packed.slices;
          const payloadBytes = batchBytes + (isFinal ? INPUT_END.length : 0);
          const chunkHead = chunkedRequest ? `${payloadBytes.toString(16)}\r\n` : '';
          const chunkTail = chunkedRequest ? (isFinal ? '\r\n0\r\n\r\n' : '\r\n') : '';
          const out = Buffer.allocUnsafe(chunkHead.length + payloadBytes + chunkTail.length);
          if (chunkHead) out.write(chunkHead, 0, 'ascii');
          let pos = chunkHead.length;
          for (const payload of batch) {
            out[pos] = 2;
            out.writeUInt32BE(payload.length, pos + 1);
            payload.copy(out, pos + 5);
            pos += 5 + payload.length;
          }
          if (isFinal) INPUT_END.copy(out, pos);
          if (chunkTail) out.write(chunkTail, chunkHead.length + payloadBytes, 'ascii');
          if (isFinal) requestDone = true;
          const ok = socket.write(out);
          packed.markSent(index);
          if (!ok && !isFinal) {
            onDrain = pump;
            socket.once('drain', pump);
            return;
          }
        }
      };
      pump();
    };
    // Pipelines multi-slice batches across the 2-worker zstd thread pool while keeping `#early` moving on the socket
    // at t=0 and bounding in-flight batches to ZSTD_PIPELINE_BATCHES behind TLS backpressure.
    const writePackedInput = (packed: PackedInput) => {
      if (!packed.usesWorkerPool || packed.slices <= packed.earlyCount) {
        writePackedInputSync(packed);
        return;
      }
      const runHash = packed.beginStreamHash();
      let nextSlice = packed.earlyCount;
      let sentSlices = 0;
      let waitingDrain = false;
      let pumping = false;
      const inflight: Array<{ endSlice: number; promise: Promise<Buffer> }> = [];
      const launchNext = () => {
        if (nextSlice >= packed.slices) return;
        const startSlice = nextSlice;
        const endSlice = Math.min(packed.slices, startSlice + ZSTD_BATCH_SLICES);
        nextSlice = endSlice;
        const plainSlice = packed.data.subarray(startSlice * MAX_ZSTD_PLAIN, endSlice * MAX_ZSTD_PLAIN);
        const ab = new ArrayBuffer(plainSlice.length);
        const copy = Buffer.from(ab);
        plainSlice.copy(copy);
        runHash.update(copy);
        const fallbackSnapshot = Buffer.from(copy);
        const workerJob = ZSTD_POOL.packBatch(ab);
        const promise = workerJob
          ? workerJob.catch(() => packed.packFramedFallback(fallbackSnapshot))
          : Promise.resolve(packed.packFramedFallback(fallbackSnapshot));
        inflight.push({ endSlice, promise });
      };
      while (inflight.length < ZSTD_PIPELINE_BATCHES && nextSlice < packed.slices) {
        launchNext();
      }
      if (packed.earlyCount > 0) {
        const earlyFrames = packed.earlyFramed();
        const isFinal = packed.earlyCount >= packed.slices;
        if (isFinal) requestDone = true;
        const ok = socket.write(wrapRequestFrames(earlyFrames, isFinal, chunkedRequest));
        sentSlices = packed.earlyCount;
        if (isFinal) {
          packed.commitStreamDigest(runHash.digest('hex'));
          return;
        }
        if (!ok) {
          waitingDrain = true;
          onDrain = () => {
            onDrain = undefined;
            waitingDrain = false;
            void drainQueue();
          };
          socket.once('drain', onDrain);
        }
      }
      const drainQueue = async () => {
        if (pumping || waitingDrain || settled || socket.destroyed) return;
        pumping = true;
        try {
          while (!settled && !socket.destroyed && !waitingDrain && inflight.length > 0) {
            const head = inflight[0]!;
            const framed = await head.promise;
            if (settled || socket.destroyed) return;
            inflight.shift();
            if (nextSlice < packed.slices) launchNext();
            const isFinal = head.endSlice >= packed.slices;
            if (isFinal) requestDone = true;
            const ok = socket.write(wrapRequestFrames(framed, isFinal, chunkedRequest));
            sentSlices = head.endSlice;
            if (isFinal && sentSlices === packed.slices) {
              packed.commitStreamDigest(runHash.digest('hex'));
              return;
            }
            if (!ok) {
              waitingDrain = true;
              onDrain = () => {
                onDrain = undefined;
                waitingDrain = false;
                void drainQueue();
              };
              socket.once('drain', onDrain);
              return;
            }
          }
        } finally {
          pumping = false;
        }
      };
      void drainQueue();
    };
    const afterEnd = () => {
      if (!chunked?.done || settled) return;
      if (ended) endWith(ended);
      // The answer ended whole with no End frame: no more frames can come on this connection.
      else finish(safeError('Amber frame stream closed before its End frame', undefined, 'stream_dropped'));
    };
    const onData = (chunk: Buffer) => {
      heard();
      if (!take(chunk)) return;
      if (!ended) drain();
      afterEnd();
    };
    const lost = (message: string) => {
      // After the End frame, only the answer's last chunk was missing: the stream is whole, its connection is not.
      if (ended) endWith(ended);
      else finish(safeError(message, undefined, 'stream_dropped'));
    };
    const onError = () => lost('Amber frame stream connection failed');
    const onClose = () => lost('Amber frame stream closed before its End frame');
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    heard();
    if (!take(earlyBytes)) return;
    drain();
    afterEnd();
    if (settled) return;
    socket.resume();
    if (answer && !chunkedRequest) return;
    if (input instanceof PackedInput && input.slices) writePackedInput(input);
    else if (Buffer.isBuffer(input) && input.length) writeBatchedInput(input);
    else if (!socket.destroyed) {
      requestDone = true;
      socket.write(chunkedRequest ? encodeHttpChunk(INPUT_END, true) : INPUT_END);
    }
  });
}

class RefreshSessionError extends Error {}
/** A pre-HOST-F Door rejected a chunked frame POST and closed the probe socket: bind a fresh session and use 101 Upgrade. */
class FallbackUpgradeError extends Error {}
/** A Door that said copy_zstd refused `compression` and its connection went with it: the copy goes again, as it is. */
class RetryPlainCopy extends Error {}

const VOLUME_ID = /^vol_[a-z2-7]{16}$/;
/** Waits between creates that a host refused because it still held the volume: about 2.3 s over 6 tries. */
const VOLUME_IN_USE_RETRY_MS = [75, 150, 300, 600, 1_200];
/**
 * Waits between creates whose volume the site placed on a host that cannot take it yet (`moved`, VOL-39). This happens
 * after a first attach that failed, until the volume's home host reports it, within 60 s. The last wait repeats.
 */
const VOLUME_MOVED_RETRY_MS = [1_000, 2_000, 5_000];
/** Door refusals of a create with a volume, after the site placed it: only these are tried again. */
const HOST_VOLUME_REFUSALS = new WeakMap<object, 'volume_in_use' | 'moved'>();

/** The most forks that one `fork-batch` call takes: the host's cap (MAX_FORK_BATCH in amber-orchestrator). */
const MAX_FORK_BATCH = 32;
/** How many label sweeps (reconcileAllocation) of one client ask the site at one time. */
const MAX_LABEL_SWEEPS = 8;
/** How long a sweep that found nothing after a failure with no answer waits before it looks once more. */
const SWEEP_AGAIN_MS = 150;
/** Errors of a create or fork that the client never sent to the site. */
const UNSENT = new WeakSet<object>();

/** An error for a create or fork that the client never sent to the site, so that no sweep looks for it. */
function unsentError(message: string): Error {
  const error = safeError(message);
  UNSENT.add(error);
  return error;
}

/**
 * Whether a failed create or fork placed nothing on the site, so that no sweep of its label is needed: the client did
 * not send it, or the site refused it before any placement.
 */
function placedNothing(error: unknown): boolean {
  if (error && typeof error === 'object' && UNSENT.has(error)) return true;
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 413
    || status === 415 || status === 422 || (status === 429 && code === 'limit_reached') || (status === 503 && code === 'no_room');
}

/** Whether a failure came with no answer from the site: no HTTP status, as a lost connection or a cut answer. */
function noAnswer(error: unknown): boolean {
  return typeof ((error ?? {}) as { status?: unknown }).status !== 'number';
}

/** What an operation fails with when it needs a session pass after its client closed. */
const CLIENT_CLOSED = 'Amber client is closed';

/** What a fork that never reached the site fails with when its client closes. */
const FORK_CLOSED = 'Amber client closed before the fork reached the site';

/** A fork that waits for one counted site call with the identical forks of its turn (AmberClient.reserveFork). */
interface ForkReserve {
  /** The body that this fork sends to the site alone, with its own request label. */
  body: Record<string, unknown>;
  requestLabel: string;
  done: (placed: Record<string, unknown>) => void;
  failed: (error: unknown) => void;
  /** Takes the fork out of its parent's host wave, so that the others need not wait while it cleans up. */
  leave: () => void;
}

/**
 * Whether the site refused a counted fork call before it placed any fork, so that each fork can ask alone: a counted
 * call is all or none, so 429 `limit_reached` and 503 `no_room` can refuse it where some forks alone still fit. A
 * 400 or 422 is also a site that does not take `count`.
 */
function countRefusedBeforePlacing(error: unknown): boolean {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  return status === 400 || status === 422 || (status === 429 && code === 'limit_reached') || (status === 503 && code === 'no_room');
}

/**
 * How long the forks of one parent that are ready for the host wait for the forks of the same wave whose site answer
 * is still on its way. The wait starts when the first fork is ready, so a slow site answer never holds up the others
 * for longer.
 */
const FORK_WAVE_WAIT_MS = 15;
/** The longest `ready_timeout_ms` that a host takes for a fork in a batch. A fork that asks for more goes alone. */
const MAX_BATCH_READY_TIMEOUT_MS = 60_000;
/** The longest `ready_timeout_ms` that a host takes for any create or fork (MAX_READY_TIMEOUT_MS in amber-orchestrator). */
const MAX_READY_TIMEOUT_MS = 300_000;

type HostPassReply = { reply: HttpReply; sessionParked: boolean };

/** A fork that the site placed, waiting for its call to the host. */
interface ForkJob {
  id: string;
  placement: PlacementAnswer;
  forkPass: string;
  /** What the fork's entry in a batch carries: `labels` and `ready_timeout_ms`, as the single call sends them. */
  options: Record<string, unknown>;
  /** The fork's own call to the host, with its session bound to the socket, as a fork that goes alone makes it. */
  alone: () => Promise<HostPassReply>;
  done: (reply: HostPassReply) => void;
  failed: (error: unknown) => void;
}

/** The forks of one parent that started together: how many wait for the site, and those that are ready. */
interface ForkWave {
  atSite: number;
  ready: ForkJob[];
  timer?: ReturnType<typeof setTimeout>;
}

function forkBatchEntry(job: ForkJob): { fork_pass: string; options: Record<string, unknown> } {
  return { fork_pass: job.forkPass, options: job.options };
}

/**
 * The calls of ready forks: one `fork-batch` for each Door, of at most MAX_FORK_BATCH forks and DOOR_BODY_BYTES of
 * body. A Door is its machine, address and pins. The box name that a placement also names is each child's own, so it
 * is not part of the key: the batch goes with the first child's placement, as a single fork goes with its child's.
 */
function forkBatchChunks(jobs: ForkJob[]): ForkJob[][] {
  const doors = new Map<string, ForkJob[]>();
  for (const job of jobs) {
    const { mid, host, port, pin, nextPin } = job.placement;
    const key = [mid, host, port, pin.toString('hex'), nextPin?.toString('hex') ?? ''].join('|');
    doors.set(key, [...(doors.get(key) ?? []), job]);
  }
  const chunks: ForkJob[][] = [];
  // `{"forks":[` and `]}`, and a comma between two entries.
  const frame = Buffer.byteLength('{"forks":[]}');
  for (const group of doors.values()) {
    let chunk: ForkJob[] = [];
    let bytes = frame;
    for (const job of group) {
      const entry = Buffer.byteLength(JSON.stringify(forkBatchEntry(job)));
      if (chunk.length && (chunk.length >= MAX_FORK_BATCH || bytes + 1 + entry > DOOR_BODY_BYTES)) {
        chunks.push(chunk);
        chunk = [];
        bytes = frame;
      }
      bytes += (chunk.length ? 1 : 0) + entry;
      chunk.push(job);
    }
    if (chunk.length) chunks.push(chunk);
  }
  return chunks;
}

/**
 * Whether a host refused a whole `fork-batch` before it spent any pass, so that each fork can go alone: 413 from the
 * Door's body limit, 400 `usage` (more forks than the host takes at once), or 503 that says `started: false`. A 404
 * or 405 is not one: a host from before `fork-batch` spends the first pass on an unknown path before it answers 404.
 */
function forkBatchRefusedBeforeSpend(reply: HttpReply): boolean {
  if (reply.status === 413) return true;
  if (reply.status === 400) return responseCode(reply) === 'usage';
  if (reply.status !== 503) return false;
  try {
    const error = jsonObject(reply.body, 'Amber Door').error as { data?: { started?: unknown } } | undefined;
    return error?.data?.started === false;
  } catch {
    return false;
  }
}

function volumeId(value: unknown): string {
  if (typeof value !== 'string' || !VOLUME_ID.test(value)) throw safeError('Amber volume ID must match /^vol_[a-z2-7]{16}$/');
  return value;
}

function volumeData(value: unknown): AmberVolumeData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw safeError('Amber returned invalid volume data');
  const copy = { ...(value as Record<string, unknown>) } as AmberVolumeData;
  copy.id = volumeId(copy.id);
  if (!Array.isArray(copy.attached)) copy.attached = [];
  return copy;
}

/** The volume mounts of a create, as the site takes them. One at most in v1. */
function siteVolumes(volumes: AmberVolumeMount[]): Array<Record<string, unknown>> {
  if (!Array.isArray(volumes) || volumes.length > 1) throw safeError('Amber mounts one volume at most in a sandbox');
  return volumes.map((mount) => {
    if (!mount || typeof mount.mountPath !== 'string' || !mount.mountPath.startsWith('/')) {
      throw safeError('Amber volume mountPath must be an absolute path');
    }
    if (mount.mode !== undefined && mount.mode !== 'rw' && mount.mode !== 'ro') throw safeError('Amber volume mode must be rw or ro');
    return { id: volumeId(mount.id), mount_path: mount.mountPath, mode: mount.mode ?? 'rw' };
  });
}

/**
 * The site's binds for the volumes of a create, as the Door takes them. The create pass binds them (VOL-39), so they
 * go to the Door field for field, and a site that bound none for a create that asked for one is refused.
 */
function hostVolumes(value: unknown, asked: number): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length !== asked) throw safeError('Amber site did not bind the sandbox\'s volume');
  return value.map((bind) => {
    const item = bind && typeof bind === 'object' ? bind as Record<string, unknown> : {};
    const size = item.size_gib;
    if (
      typeof item.mount_path !== 'string'
      || (item.mode !== 'rw' && item.mode !== 'ro')
      || typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 64
      || typeof item.expect_new !== 'boolean'
    ) {
      throw safeError('Amber site returned an invalid volume bind');
    }
    return { id: volumeId(item.id), mount_path: item.mount_path, mode: item.mode, size_gib: size, expect_new: item.expect_new };
  });
}

/** Whether box data says the box holds a volume. */
function dataHoldsVolume(data: AmberBoxData): boolean {
  return Array.isArray(data.volumes) && data.volumes.length > 0;
}

/** Whether the site's view of a sandbox, in a reply that may lack one, says the sandbox holds a volume. */
function siteHoldsVolume(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && dataHoldsVolume(value as AmberBoxData));
}

function boxId(value: unknown): string {
  if (typeof value !== 'string' || !/^box_[a-z2-7]{16}$/.test(value)) throw safeError('Amber returned an invalid sandbox ID');
  return value;
}

function boxData(value: unknown, fallbackId?: string): AmberBoxData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw safeError('Amber returned invalid sandbox data');
  const copy = { ...(value as Record<string, unknown>) } as AmberBoxData;
  copy.id = boxId(copy.id ?? fallbackId);
  return copy;
}

function hostData(reply: HttpReply, fallbackId?: string): AmberBoxData {
  if (reply.status < 200 || reply.status >= 300) throw doorReplyError(reply);
  const parsed = jsonObject(reply.body, 'Amber Door');
  return boxData(parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed, fallbackId);
}

/**
 * What a download does after a stream that began at `offset` failed: `retry` resumes after the bytes it holds,
 * `restart` drops them and starts at byte 0, `restart_anew` does that and asks for no resume again, `raise` gives up.
 */
type CopyOutStep = 'retry' | 'restart' | 'restart_anew' | 'raise';

function copyOutStep(error: unknown, offset: number): CopyOutStep {
  const { status, code } = error as { status?: number; code?: string };
  if (offset && code === 'prefix_mismatch') return 'restart';
  if (offset && (status === 400 || code === 'usage')) return 'restart_anew';
  if (status === 502 || status === 503 || status === 504) return 'retry';
  if (code !== undefined && COPY_OUT_RETRY_CODES.has(code)) return 'retry';
  return 'raise';
}

/**
 * True when a resumed copy-out found that the file changed. A host says so with `prefix_mismatch`, and the agent's
 * copy helper with `copy_failed` and a message that names it.
 */
function isPrefixMismatch(end: Record<string, unknown>): boolean {
  const raw = end.error as Record<string, unknown> | undefined;
  return raw?.code === 'prefix_mismatch'
    || (raw?.code === 'copy_failed' && typeof raw.message === 'string' && raw.message.includes('prefix_mismatch'));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * HTTP/2 site connections, by origin, shared by every client in the process like SITE_AGENT. One TLS connection
 * carries up to `maxStreams` site calls at once, so 100 creates at once pay one TCP and TLS handshake, not 100. An
 * idle connection holds no ref, so it never keeps Node open. It closes after `idleMs`, longer than the 60 s that a
 * caller can wait between a create and its delete. At `maxConnections` full connections, a call waits for a free
 * stream. When every one of them allows no stream at all, it waits `zeroLimitWaitMs` for the site to raise its limit,
 * then closes the oldest of them and dials. `prewarm` lets a client dial its site when it is made. A site that does not
 * choose h2 by ALPN gets its calls through SITE_AGENT.
 */
const SITE_H2 = { maxStreams: 100, maxConnections: 8, idleMs: 90_000, zeroLimitWaitMs: 50, prewarm: true };
/** The most site origins the pool keeps: the one used least recently closes when another one opens. */
const MAX_SITE_ORIGINS = 64;
/**
 * The receive windows of a site connection: 1 MiB for each stream and 4 MiB for the connection, so 100 answers at once
 * never wait on Node's 64 KiB default. Each answer stays capped at MAX_RESPONSE_BYTES.
 */
const SITE_STREAM_WINDOW = 1024 * 1024;
const SITE_CONNECTION_WINDOW = 4 * 1024 * 1024;
/** Hosts that a new client does not dial ahead: a site on this machine costs no handshake worth saving. */
const LOOPBACK_SITE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

interface SiteSession {
  session: http2.ClientHttp2Session;
  socket: tls.TLSSocket;
  /** Calls that hold a stream of this connection, or are about to open one. */
  active: number;
  /** True once the connection said GOAWAY, failed or closed: it takes no new call. */
  done: boolean;
  /**
   * True once the site said GOAWAY. Node then gives each open stream the GOAWAY's code as its rstCode, so only a
   * stream above goawayLast proves that the site never read it, whatever its rstCode says.
   */
  goawaySeen: boolean;
  /** The lowest last stream of the site's GOAWAYs: a stream above it went unread. */
  goawayLast?: number;
  idle?: ReturnType<typeof setTimeout>;
}

interface SiteDial {
  /** The new connection, or undefined when the site chose HTTP/1.1. */
  promise: Promise<SiteSession | undefined>;
  socket: tls.TLSSocket;
}

interface SiteOrigin {
  /** The site chose HTTP/1.1 by ALPN, so its calls go through SITE_AGENT. */
  http1: boolean;
  sessions: SiteSession[];
  /** The one dial that every call to this origin waits for while no connection has a free stream. */
  dial?: SiteDial;
  /** The CA and lookup of SITE_AGENT that verified this origin's connections: another pair never reuses them. */
  ca: unknown;
  lookup: unknown;
  /** Resolved when a stream of this origin closes or a connection leaves, for calls that wait at maxConnections. */
  freed?: { promise: Promise<void>; resolve: () => void };
}

const SITE_ORIGINS = new Map<string, SiteOrigin>();
/** Errors of a site call that the site never read: no stream opened, REFUSED_STREAM, or a stream above a GOAWAY. */
const SITE_PRESEND = new WeakSet<object>();

function presendError(message: string): Error {
  const error = safeError(message);
  SITE_PRESEND.add(error);
  return error;
}

function siteOrigin(url: URL): SiteOrigin {
  const { ca, lookup } = SITE_AGENT.options;
  let origin = SITE_ORIGINS.get(url.origin);
  if (origin && (origin.ca !== ca || origin.lookup !== lookup)) {
    // A connection verified under another CA or lookup is never reused.
    endSiteOrigin(origin);
    SITE_ORIGINS.delete(url.origin);
    origin = undefined;
  }
  if (origin) {
    // The origin used last goes to the end, so that the cap ends the one used least recently.
    SITE_ORIGINS.delete(url.origin);
    SITE_ORIGINS.set(url.origin, origin);
  } else {
    const oldest = SITE_ORIGINS.size >= MAX_SITE_ORIGINS ? SITE_ORIGINS.keys().next().value : undefined;
    if (oldest !== undefined) {
      endSiteOrigin(SITE_ORIGINS.get(oldest)!);
      SITE_ORIGINS.delete(oldest);
    }
    origin = { http1: false, sessions: [], ca, lookup };
    SITE_ORIGINS.set(url.origin, origin);
  }
  return origin;
}

/** Ends an origin that leaves the pool: its dial stops, and each connection closes once its streams end. */
function endSiteOrigin(origin: SiteOrigin): void {
  origin.dial?.socket.destroy();
  for (const entry of origin.sessions.splice(0)) {
    entry.done = true;
    if (entry.idle) clearTimeout(entry.idle);
    entry.idle = undefined;
    entry.session.close();
  }
  wakeSiteWaiters(origin);
}

/** A promise that the next stream to close, or connection to leave, of this origin resolves. */
function siteFreed(origin: SiteOrigin): Promise<void> {
  if (!origin.freed) {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    origin.freed = { promise, resolve };
  }
  return origin.freed.promise;
}

function wakeSiteWaiters(origin: SiteOrigin): void {
  const freed = origin.freed;
  origin.freed = undefined;
  freed?.resolve();
}

/** A connection of the origin with a free stream, claimed for one call: it holds a ref until its calls end. */
function claimSiteSession(origin: SiteOrigin): SiteSession | undefined {
  for (const entry of origin.sessions) {
    if (entry.done || entry.session.closed || entry.session.destroyed) continue;
    // A site that allows 0 streams gets none: its limit is 0, not the default.
    const remote = entry.session.remoteSettings?.maxConcurrentStreams;
    const limit = typeof remote === 'number' ? Math.min(remote, SITE_H2.maxStreams) : SITE_H2.maxStreams;
    if (entry.active >= limit) continue;
    entry.active += 1;
    if (entry.active === 1) {
      if (entry.idle) clearTimeout(entry.idle);
      entry.idle = undefined;
      entry.session.ref();
      entry.socket.ref();
    }
    return entry;
  }
  return undefined;
}

function releaseSiteSession(origin: SiteOrigin, entry: SiteSession): void {
  entry.active -= 1;
  if (entry.active === 0) idleSiteSession(origin, entry);
  wakeSiteWaiters(origin);
}

/** An idle connection gives up its ref, and closes after `idleMs`, or at once when it takes no new call. */
function idleSiteSession(origin: SiteOrigin, entry: SiteSession): void {
  entry.session.unref();
  entry.socket.unref();
  if (entry.done) {
    entry.session.close();
    return;
  }
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = setTimeout(() => {
    dropSiteSession(origin, entry);
    entry.session.close();
  }, SITE_H2.idleMs);
  entry.idle.unref();
}

function dropSiteSession(origin: SiteOrigin, entry: SiteSession): void {
  entry.done = true;
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = undefined;
  const at = origin.sessions.indexOf(entry);
  if (at >= 0) origin.sessions.splice(at, 1);
  // An idle connection that leaves has no stream to wait for, and no idle timer any more: it closes now.
  if (entry.active === 0 && !entry.session.closed && !entry.session.destroyed) entry.session.close();
  wakeSiteWaiters(origin);
}

function openSiteSession(url: URL, origin: SiteOrigin, socket: tls.TLSSocket): SiteSession {
  const session = http2.connect(url.origin, {
    createConnection: () => socket,
    settings: { initialWindowSize: SITE_STREAM_WINDOW },
  });
  const entry: SiteSession = { session, socket, active: 0, done: false, goawaySeen: false };
  const end = () => dropSiteSession(origin, entry);
  session.once('connect', () => {
    try {
      session.setLocalWindowSize(SITE_CONNECTION_WINDOW);
    } catch {
      // A connection that closed before this keeps the default window, and takes no call.
    }
  });
  // An idle connection that fails or hears GOAWAY leaves the pool, and never throws: its calls fail on their own.
  session.on('error', end);
  session.on('goaway', (_code: number, lastStreamID: number) => {
    entry.goawaySeen = true;
    if (Number.isInteger(lastStreamID) && lastStreamID >= 0) {
      entry.goawayLast = Math.min(entry.goawayLast ?? lastStreamID, lastStreamID);
    }
    end();
  });
  session.on('close', end);
  session.on('frameError', () => undefined);
  // A site that raises its stream limit frees streams as a closed stream does.
  session.on('remoteSettings', () => wakeSiteWaiters(origin));
  origin.sessions.push(entry);
  idleSiteSession(origin, entry);
  return entry;
}

/**
 * The one TCP and TLS dial of an origin that every waiting call shares. Its socket holds no ref: a call that waits
 * holds its own timer. It offers h2 and HTTP/1.1 by ALPN and verifies the site's certificate as SITE_AGENT does,
 * with the CA and lookup that a test sets on SITE_AGENT. Its own timer is at least DEFAULT_TIMEOUT_MS, so a call with
 * a short timeout that started it never ends it for the calls that wait longer.
 */
function dialSite(url: URL, origin: SiteOrigin, timeoutMs: number): SiteDial {
  if (origin.dial) return origin.dial;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const agent = SITE_AGENT.options;
  const socket = tls.connect({
    host,
    port: Number(url.port) || 443,
    ...(isIP(host) ? {} : { servername: host }),
    ALPNProtocols: ['h2', 'http/1.1'],
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ca: agent.ca,
    lookup: agent.lookup,
  });
  socket.unref();
  const promise = new Promise<SiteSession | undefined>((resolve, reject) => {
    const timer = setTimeout(
      () => socket.destroy(safeError('Amber site request timed out')),
      Math.max(timeoutMs, DEFAULT_TIMEOUT_MS),
    );
    timer.unref();
    const failed = (error: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error.name === 'AmberError' ? error : safeError('Amber site could not be reached'));
    };
    // A site that closes the TCP connection during the handshake fails the dial at once.
    const closed = () => failed(safeError('Amber site could not be reached'));
    socket.once('error', failed);
    socket.once('close', closed);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      socket.off('error', failed);
      socket.off('close', closed);
      socket.on('error', () => undefined);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
      if (socket.alpnProtocol !== 'h2') {
        origin.http1 = true;
        socket.destroy();
        resolve(undefined);
        return;
      }
      resolve(openSiteSession(url, origin, socket));
    });
  });
  const dial: SiteDial = { promise, socket };
  const settled = () => {
    if (origin.dial === dial) origin.dial = undefined;
  };
  promise.then(settled, settled);
  origin.dial = dial;
  return dial;
}

/** Dials the site of a new client in the background, so its first call finds a connection: errors are dropped. */
function warmSiteOrigin(siteUrl: string, timeoutMs: number): void {
  try {
    const url = new URL(siteUrl);
    if (!SITE_H2.prewarm || url.protocol !== 'https:' || LOOPBACK_SITE_HOSTS.has(url.hostname)) return;
    const origin = siteOrigin(url);
    if (origin.http1 || origin.dial || origin.sessions.some((entry) => !entry.done)) return;
    dialSite(url, origin, timeoutMs).promise.catch(() => undefined);
  } catch {
    // A client made offline, or with a site that cannot be dialed, still works: its first call fails on its own.
  }
}

/**
 * Waits for a shared dial or a free stream, but no longer than this call's own timeout or signal. Its timer keeps
 * Node open. A call that gives up here opened no stream, so its error is marked as never sent.
 */
function siteWait<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      reject(unsentError('Amber site request aborted'));
    };
    const timer = setTimeout(() => {
      finish();
      reject(unsentError('Amber site request timed out'));
    }, Math.max(1, timeoutMs));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => {
      finish();
      resolve(value);
    }, (error: unknown) => {
      finish();
      reject(error);
    });
  });
}

/** The JSON answer of a site call, or the error for its status: one rule for HTTP/1.1 and HTTP/2. */
function siteAnswer(status: number, raw: Buffer): { error: unknown } | { value: Record<string, unknown> } {
  const failed = status < 200 || status >= 300;
  let parsed: Record<string, unknown> = {};
  let plain = false;
  if (raw.length) {
    try {
      parsed = jsonObject(raw, 'Amber site');
    } catch (error) {
      // A refusal keeps its status when its body is not JSON, as from a proxy or an older route.
      if (!failed) return { error };
      plain = true;
    }
  }
  if (failed) return { error: siteRefusal(status, parsed, plain) };
  return { value: parsed };
}

/** The error of a site refusal: its status, and the code of its JSON body, or `unknown` for a body that is not JSON. */
function siteRefusal(status: number, parsed: Record<string, unknown>, plain: boolean): Error {
  const nested = parsed.error;
  const code = plain ? 'unknown' : normalizeErrorCode(nested && typeof nested === 'object'
    ? (nested as Record<string, unknown>).code
    : undefined);
  return safeError(`Amber site request failed (${status}, ${code})`, status, code);
}

/** The path of a batch of creates on the site, `{ creates: [body, ...] }` answered `{ results: [{ status, body }] }`. */
const CREATE_BATCH_PATH = '/api/v1/sandboxes/batch';
/**
 * The most creates in one batch call. The site takes up to 128 and coalesces up to 100; 100 sends a 100-sandbox
 * burst in one HTTP/2 call, and splits larger bursts into parallel calls of about equal size.
 */
const CREATE_BATCH_MOST = 100;
/** Batch refusals that come before the site read any create of it: its creates go alone. */
const BATCH_REFUSED_UNREAD = new Set([400, 404, 405, 413, 415, 422]);

interface CreateItem {
  body: Record<string, unknown>;
  done: (placed: Record<string, unknown>) => void;
  failed: (error: unknown) => void;
}

/** One create's answer in a batch, as `POST /api/v1/sandboxes` would give it alone. */
function batchResult(result: unknown): { error: unknown } | { value: Record<string, unknown> } {
  const { status, body } = (result && typeof result === 'object' ? result : {}) as { status?: unknown; body?: unknown };
  if (typeof status !== 'number' || !Number.isInteger(status)) {
    return { error: safeError('Amber site did not answer each create of its batch once') };
  }
  const parsed = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
  if (status >= 200 && status < 300) return parsed ? { value: parsed } : { error: safeError('Amber site returned invalid JSON') };
  return { error: siteRefusal(status, parsed ?? {}, parsed === undefined) };
}

/** The form of a sandbox ID, as a create alone checks it. */
const BOX_ID = /^box_[a-z2-7]{16}$/;

/**
 * Each create's answer in a batch, or undefined when the batch as a whole cannot be trusted: a status outside 100 to
 * 599, a placed create whose body has no valid sandbox id, two placed creates with one id, or a placed create whose
 * sandbox does not carry that create's own request label. Then no create takes any answer, and each looks for its own sandbox
 * by its own label, so that no create can delete a sandbox that another one placed.
 */
function batchOutcomes(
  chunk: CreateItem[],
  results: unknown[],
): Array<{ error: unknown } | { value: Record<string, unknown> }> | undefined {
  const ids = new Set<string>();
  const outcomes: Array<{ error: unknown } | { value: Record<string, unknown> }> = [];
  for (const [index, item] of chunk.entries()) {
    const result = results[index];
    const { status, body } = (result && typeof result === 'object' ? result : {}) as { status?: unknown; body?: unknown };
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return undefined;
    if (status >= 200 && status < 300) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
      const sandbox = (body as { sandbox?: unknown }).sandbox as { id?: unknown; labels?: unknown } | undefined;
      const id = sandbox && typeof sandbox === 'object' ? sandbox.id : undefined;
      const labels = sandbox?.labels && typeof sandbox.labels === 'object' ? sandbox.labels as Record<string, unknown> : {};
      const own = (item.body.labels as Record<string, unknown> | undefined)?.[REQUEST_LABEL_KEY];
      if (
        typeof id !== 'string' || !BOX_ID.test(id) || ids.has(id) || typeof own !== 'string'
        || labels[REQUEST_LABEL_KEY] !== own
      ) {
        return undefined;
      }
      ids.add(id);
    }
    outcomes.push(batchResult(result));
  }
  return outcomes;
}

/** Errors of a batch call that found the site speaking HTTP/1.1: its creates were not sent, and go alone. */
const SITE_NEEDS_H2 = new WeakSet<object>();

/** A copy of a batch's error for each of its creates, so that no create's handling changes another's error. */
function copySiteError(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error;
  const { message, status, code } = error as { message?: unknown; status?: number; code?: string };
  const copy = safeError(typeof message === 'string' ? message : 'Amber site could not be reached', status, code);
  if (UNSENT.has(error)) UNSENT.add(copy);
  return copy;
}

/**
 * One site call as a stream of a claimed connection, which it gives back when the stream closes. A failure is marked
 * as never read (RFC 9113, 8.7) only when no stream opened, the site refused the stream with REFUSED_STREAM before
 * any GOAWAY, or a GOAWAY named a last stream below this one, each before any answer. A stream that the site may have
 * read, as one cut by a reset, a CANCEL, a timeout or a closed connection, is never sent again. Its timer is a wall
 * clock to the call's deadline, not an idle timer.
 */
function siteStream(
  origin: SiteOrigin,
  entry: SiteSession,
  url: URL,
  method: string,
  encoded: Buffer,
  headers: http2.OutgoingHttpHeaders,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // A call whose time ran out opens no stream, and sends nothing.
    if (!(timeoutMs > 0)) {
      releaseSiteSession(origin, entry);
      reject(unsentError('Amber site request timed out'));
      return;
    }
    let stream: http2.ClientHttp2Stream;
    try {
      stream = entry.session.request(
        { ':method': method, ':path': `${url.pathname}${url.search}`, ...headers },
        { endStream: encoded.length === 0 },
      );
    } catch {
      // A connection that cannot open a stream takes no more calls. Nothing went out, so the call may go again.
      dropSiteSession(origin, entry);
      releaseSiteSession(origin, entry);
      reject(presendError('Amber site could not be reached'));
      return;
    }
    let answered = false;
    let status = 0;
    /** The answer's content-length, when it gave one: a body short of it is a cut answer. */
    let declared: number | undefined;
    let length = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (error: unknown, value?: Record<string, unknown>, cancel = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) {
        resolve(value!);
        return;
      }
      if (cancel && !stream.closed) stream.close(http2.constants.NGHTTP2_CANCEL);
      reject(error);
    };
    const onAbort = () => done(safeError('Amber site request aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    // The claimed connection holds a ref while this stream is open, so this timer need not.
    const timer = setTimeout(() => done(safeError('Amber site request timed out')), Math.max(1, timeoutMs));
    timer.unref();
    stream.on('response', (head) => {
      const code = Number(head[':status']);
      if (!Number.isInteger(code) || code < 100 || code > 599) return;
      answered = true;
      status = code;
      const size = head['content-length'];
      if (typeof size === 'string' && /^\d+$/.test(size)) declared = Number(size);
    });
    stream.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_RESPONSE_BYTES) {
        done(safeError('Amber site response is too large'));
        return;
      }
      chunks.push(chunk);
    });
    // 'end' comes with END_STREAM, and also with a clean RST_STREAM(NO_ERROR), which Node ends the same way. So an end
    // with no answer is left to 'close', below, and an answer short of its content-length is a cut answer.
    stream.on('end', () => {
      if (!answered) return;
      const reset = stream.rstCode !== undefined && stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR;
      if (stream.aborted || reset || (declared !== undefined && length !== declared)) {
        done(safeError('Amber site response ended before it was complete'), undefined, false);
        return;
      }
      const answer = siteAnswer(status, Buffer.concat(chunks));
      if ('error' in answer) done(answer.error, undefined, false);
      else done(undefined, answer.value);
    });
    // The close below decides what a failed stream means.
    stream.on('error', () => undefined);
    stream.on('close', () => {
      releaseSiteSession(origin, entry);
      if (settled) return;
      const above = entry.goawaySeen && stream.id !== undefined && entry.goawayLast !== undefined
        && stream.id > entry.goawayLast;
      const refused = !entry.goawaySeen && stream.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
      if (!answered && (refused || above)) {
        done(presendError('Amber site could not be reached'), undefined, false);
      } else if (answered) {
        // An answer cut after its head fails with no status, so no create or fork is sent again.
        done(safeError('Amber site response ended before it was complete'), undefined, false);
      } else {
        done(safeError('Amber site could not be reached'), undefined, false);
      }
    });
    if (encoded.length) stream.end(encoded);
  });
}

export class AmberClient {
  readonly #config: ResolvedConfig;
  readonly #dependencies: AmberClientDependencies;
  readonly #sessions = new Map<string, BoxSessions>();
  /** The shared request for session passes that each sandbox's callers join now, before it goes out (acquireSeed). */
  readonly #seedRefills = new Map<string, SeedRefill>();
  /** The shared requests for passes that went out and wait for the site, so close() can end them. */
  readonly #refillsOut = new Set<SeedRefill>();
  /** Whether the site gives several session passes for `?sessions=N`: unknown until a shared request is answered. */
  #siteGivesSessions: boolean | undefined;
  /** The short operations of each sandbox that hold or wait for a session (laneSession). */
  readonly #lanes = new Map<string, BoxLanes>();
  /** The bounded home cache for sandboxes created by another client. */
  readonly #boxHomes = new Map<string, string>();
  /** Command identity for sandboxes created or forked here, retained until deletion or close. */
  readonly #boxCommand = new Map<string, BoxCommand>();
  readonly #defaultCommand: BoxCommand;
  /** Sandboxes this client knows to hold a volume: their delete waits for the Door, so the volume is free after it. */
  readonly #boxVolumes = new Set<string>();
  /** Snapshots that this client made or listed and has not destroyed, oldest first (rememberKnownSnapshot). */
  readonly #knownSnapshots = new Set<string>();
  /** Doors, by machine, that answered frames in a body by asking for a switch: they are older than PLC-22. */
  readonly #switchOnlyDoors = new Set<string>();
  /** Doors, by machine, confirmed to accept keep-alive chunked `application/x-amber-frames` POST streams (HOST-F). */
  readonly #chunkedFrameDoors = new Set<string>();
  /** Doors, by machine, that refused chunked `application/x-amber-frames` POST streams (pre-HOST-F). */
  readonly #noChunkedFrameDoors = new Set<string>();
  /** Single-flight first chunked-frame POST probe per machine so concurrent uploads do not probe redundantly. */
  readonly #chunkedFrameProbes = new Map<string, Promise<void>>();
  /**
   * Doors, by machine, whose last answer to a create, a fork or a session said `copy_zstd: true`: their copies go packed
   * with zstd. A Door that never said it, as a host from before it, is never sent `compression`.
   */
  readonly #copyZstdDoors = new Set<string>();
  readonly #idleDoors = new Map<string, IdleDoor[]>();
  readonly #readySessions = new Map<string, ParkedSession[]>();
  readonly #prewarmJobs = new Map<string, Set<PrewarmJob>>();
  readonly #prewarmControllers = new Map<string, Set<AbortController>>();
  readonly #deleteControllers = new Set<AbortController>();
  /** Forks of each parent that started together, so that their calls to the host go as one `fork-batch`. */
  readonly #forkWaves = new Map<string, ForkWave>();
  /**
   * The machine of each sandbox whose host said, in the answer to its create or fork, that it takes `fork-batch`
   * (`fork_batch: true`). Only forks of these parents, placed on that machine, go in a batch: a host from before
   * `fork-batch` would spend the first fork's pass before it refused the path.
   */
  readonly #boxForkBatch = new Map<string, string>();
  /** The identical forks of this turn that wait for one counted site call, by parent and options (reserveFork). */
  readonly #forkReserves = new Map<string, ForkReserve[]>();
  /** False once the site answered a counted fork call with one fork: a site from before `count` (reserveForkChunk). */
  #siteTakesForkCount = true;
  /** The creates of this turn that wait for one microtask, to go to the site together (placeCreate). */
  #createTurn: CreateItem[] | undefined;
  /** False once the site answered a batch of creates as a path it does not have: a site from before the batch route. */
  #siteTakesCreateBatch = true;
  /** Label sweeps that ask the site now, and those that wait for one of them to end (sweepLabel). */
  #labelSweeps = 0;
  readonly #sweepsWaiting: Array<() => void> = [];
  /** Waits that close() ends at once (pauseUnlessClosed). */
  readonly #closeWaits = new Set<() => void>();
  readonly #boxEpochs = new Map<string, number>();
  readonly #activeBoxOps = new Map<string, number>();
  readonly #prewarmSlots = new Slots(PREWARM_CONCURRENCY);
  #nextEpoch = 0;
  #closed = false;
  /** Aborted by close(): creates that wait for a connection give up, as never sent. */
  readonly #closeController = new AbortController();

  constructor(config: AmberConfig = {}, dependencies: AmberClientDependencies = {}) {
    this.#config = resolveAmberConfig(config);
    this.#dependencies = dependencies;
    // Every create that waits for a connection listens to the close signal: there is no limit to how many do.
    setMaxListeners(0, this.#closeController.signal);
    if (!dependencies.siteRequest && this.#config.prewarmSite) warmSiteOrigin(this.#config.siteUrl, this.#config.timeoutMs);
    const { user, person } = this.#config;
    const root = user === 'root';
    const home = user && !root ? `/home/${user}` : person?.home ?? DEFAULT_AGENT_HOME;
    this.#defaultCommand = { root, home };
  }

  /** The zstd that copies use, when there is one. */
  private get zstd(): ZstdCodec | undefined {
    const chosen = this.#dependencies.zstd;
    return chosen === undefined ? NODE_ZSTD : chosen ?? undefined;
  }

  /** Notes whether a Door takes zstd on copies, from its answer to a create, a fork or a session (copy_zstd). */
  private noteCopyZstd(placement: PlacementAnswer, data: unknown): void {
    // An answer that comes after close() notes nothing.
    if (this.#closed) return;
    if (data && typeof data === 'object' && (data as { copy_zstd?: unknown }).copy_zstd === true) {
      this.#copyZstdDoors.add(placement.mid);
    } else {
      this.#copyZstdDoors.delete(placement.mid);
    }
  }

  [REMEMBER_BOX_HOME](id: string, homeDir: string): void {
    this.rememberBoxHome(id, homeDir);
  }

  [CLIENT_TEST_STATE](id?: string): {
    boxEpochs: number;
    sessionSeeds: number;
    boxHomes: number;
    activeBoxOps: number;
    epoch: number | undefined;
    copyZstdDoors: number;
    chunkedFrameDoors: number;
    noChunkedFrameDoors: number;
    idleDoors: number;
  } {
    let idleDoors = 0;
    for (const list of this.#idleDoors.values()) idleDoors += list.length;
    return {
      copyZstdDoors: this.#copyZstdDoors.size,
      chunkedFrameDoors: this.#chunkedFrameDoors.size,
      noChunkedFrameDoors: this.#noChunkedFrameDoors.size,
      idleDoors,
      boxEpochs: this.#boxEpochs.size,
      sessionSeeds: this.#sessions.size,
      boxHomes: this.#boxHomes.size,
      activeBoxOps: this.#activeBoxOps.size,
      epoch: id === undefined ? undefined : this.#boxEpochs.get(id),
    };
  }

  /** Closes all idle Door sockets and prewarmed sessions owned by this client. */
  close(): void {
    this.#closed = true;
    this.#closeController.abort();
    // Creates that wait for this turn's microtask were not sent: they fail now, and look for nothing.
    const turn = this.#createTurn;
    this.#createTurn = undefined;
    for (const item of turn?.splice(0) ?? []) item.failed(unsentError(CLIENT_CLOSED));
    for (const controller of this.#deleteControllers) controller.abort();
    this.#deleteControllers.clear();
    for (const controllers of this.#prewarmControllers.values()) {
      for (const controller of controllers) controller.abort();
    }
    this.#prewarmControllers.clear();
    for (const wave of this.#forkWaves.values()) this.failForkWave(wave);
    this.#forkWaves.clear();
    this.#boxForkBatch.clear();
    for (const group of this.#forkReserves.values()) {
      for (const item of group.splice(0)) item.failed(unsentError(FORK_CLOSED));
    }
    this.#forkReserves.clear();
    for (const lanes of this.#lanes.values()) {
      for (const wake of lanes.waiting.splice(0)) wake(null);
    }
    this.#lanes.clear();
    // No request for passes goes out after this, and none that is out hands a pass to anyone.
    for (const refill of [...this.#seedRefills.values(), ...this.#refillsOut]) this.endRefill(refill);
    this.#seedRefills.clear();
    this.#refillsOut.clear();
    this.#knownSnapshots.clear();
    for (const end of [...this.#closeWaits]) end();
    this.#boxHomes.clear();
    this.#boxCommand.clear();
    this.#boxVolumes.clear();
    this.#switchOnlyDoors.clear();
    this.#chunkedFrameDoors.clear();
    this.#noChunkedFrameDoors.clear();
    this.#chunkedFrameProbes.clear();
    this.#copyZstdDoors.clear();
    for (const id of new Set([...this.#readySessions.keys(), ...this.#prewarmJobs.keys(), ...this.#sessions.keys()])) {
      this.evictSandbox(id);
    }
    for (const [key, idle] of this.#idleDoors.entries()) {
      this.#idleDoors.delete(key);
      for (const entry of idle) {
        entry.detach();
        entry.socket.destroy();
      }
    }
  }

  /**
   * One site call with one deadline, `timeoutMs` from now, across its wait for a connection, its stream, its one
   * resend, and its HTTP/1.1 fallback. `h2Only` fails the call, unsent, when the site speaks HTTP/1.1. A create sets
   * `sendsNothingOnceClosed`: once the client closes, it goes out no more, and one that waits for a connection gives
   * up. A call that went out before is not touched, and its own handling after it goes on.
   */
  private async requestSite(
    method: string,
    target: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = this.#config.timeoutMs,
    h2Only = false,
    sendsNothingOnceClosed = false,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw unsentError('Amber site request aborted');
    if (this.#dependencies.siteRequest) return this.#dependencies.siteRequest(method, target, body);
    const closed = () => sendsNothingOnceClosed && this.#closed;
    if (closed()) throw unsentError(CLIENT_CLOSED);
    if (!(timeoutMs > 0)) throw unsentError('Amber site request timed out');
    // The call's one deadline, from before any work of its own: its encoding comes out of its time too.
    const deadline = Date.now() + timeoutMs;
    const url = new URL(target, `${this.#config.siteUrl}/`);
    let encoded: Buffer;
    try {
      encoded = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    } catch (error) {
      if (error && typeof error === 'object') UNSENT.add(error);
      throw error;
    }
    if (deadline - Date.now() <= 0) throw unsentError('Amber site request timed out');
    // A create's wait for a connection, and for a socket on HTTP/1.1, also ends when its client closes.
    const close = sendsNothingOnceClosed ? this.#closeController.signal : undefined;
    if (url.protocol === 'https:') {
      const origin = siteOrigin(url);
      const headers: http2.OutgoingHttpHeaders = {
        // Node would send `host:443`; HTTP/1.1 sends `url.host` in Host, so this does too.
        ':authority': url.host,
        accept: 'application/json',
        'accept-encoding': 'identity',
        authorization: `Bearer ${this.#config.apiKey}`,
        'content-length': String(encoded.length),
        ...(encoded.length ? { 'content-type': 'application/json' } : {}),
        'user-agent': 'computesdk-amber',
      };
      // A call that the site never read goes once more, within its time; one that the site may have read never does.
      // The stream itself listens to `signal` only, so a create that went out is never cut by its client's close.
      const waits = close ? signal ? AbortSignal.any([signal, close]) : close : signal;
      for (let attempt = 0; ; attempt += 1) {
        if (closed()) throw unsentError(CLIENT_CLOSED);
        if (signal?.aborted) throw unsentError('Amber site request aborted');
        const left = deadline - Date.now();
        if (left <= 0) throw unsentError('Amber site request timed out');
        let entry: SiteSession | undefined;
        try {
          entry = await this.siteSession(url, origin, waits, left);
        } catch (error) {
          if (closed()) throw unsentError(CLIENT_CLOSED);
          // No stream opened, so nothing of this call went out.
          if (error && typeof error === 'object') UNSENT.add(error);
          throw error;
        }
        // Nothing goes out after the call's time, its abort, or its client's close: each fails it as never sent. The
        // time left is read once, and is the time the stream or the HTTP/1.1 call gets.
        const afterWait = deadline - Date.now();
        const fail = closed() ? CLIENT_CLOSED
          : signal?.aborted ? 'Amber site request aborted'
          : afterWait <= 0 ? 'Amber site request timed out'
          : undefined;
        if (fail) {
          if (entry) releaseSiteSession(origin, entry);
          throw unsentError(fail);
        }
        if (!entry) {
          if (!h2Only) return this.requestSiteHttp1(url, method, encoded, signal, afterWait, close);
          const error = unsentError('Amber site speaks HTTP/1.1');
          SITE_NEEDS_H2.add(error);
          throw error;
        }
        try {
          return await siteStream(origin, entry, url, method, encoded, headers, signal, afterWait);
        } catch (error) {
          const unsent = error !== null && typeof error === 'object' && SITE_PRESEND.has(error);
          if (!unsent || attempt > 0) {
            if (unsent) UNSENT.add(error);
            throw error;
          }
        }
      }
    }
    return this.requestSiteHttp1(url, method, encoded, signal, deadline - Date.now(), close);
  }

  /**
   * A connection of the site's origin with a free stream, claimed for one call, or undefined when the site speaks
   * HTTP/1.1. While no connection has a free stream, every call waits for the origin's one dial. At maxConnections
   * full connections, a call waits for a stream to close instead, within its own time.
   */
  private async siteSession(
    url: URL,
    origin: SiteOrigin,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<SiteSession | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (let stale = 0; ;) {
      if (origin.http1) return undefined;
      const entry = claimSiteSession(origin);
      if (entry) return entry;
      const left = deadline - Date.now();
      if (left <= 0) throw unsentError('Amber site request timed out');
      if (!origin.dial && origin.sessions.length >= SITE_H2.maxConnections) {
        if (!origin.sessions.every((entry) => entry.active === 0)) {
          await siteWait(siteFreed(origin), signal, left);
          continue;
        }
        // No stream of these connections can close: each allows none. A site that raises its limit soon wakes this
        // wait at once. Else the oldest such connection goes, and a new one is dialed, at most twice for the call.
        try {
          await siteWait(siteFreed(origin), signal, Math.min(SITE_H2.zeroLimitWaitMs, left));
          continue;
        } catch (error) {
          if (signal?.aborted) throw error;
        }
        // A call whose own time ran out drops no connection, as a call with more time may still wait on it.
        if (deadline - Date.now() <= 0) throw unsentError('Amber site request timed out');
        const claimed = claimSiteSession(origin);
        if (claimed) return claimed;
        const shut = origin.sessions.find((entry) => entry.active === 0
          && entry.session.remoteSettings?.maxConcurrentStreams === 0);
        if (shut) {
          if (stale >= 2) throw unsentError('Amber site could not be reached');
          stale += 1;
          dropSiteSession(origin, shut);
        }
        continue;
      }
      const opened = await siteWait(dialSite(url, origin, left).promise, signal, left);
      // A new connection that closed before any call took it counts against the call: the second one fails it.
      if (opened?.done && (stale += 1) > 1) throw unsentError('Amber site could not be reached');
    }
  }

  /**
   * One site call over HTTP/1.1, through SITE_AGENT, within `timeoutMs` of wall-clock time. `closeSignal` is a create's
   * client's close: while the request still waits for a socket it sent nothing, and the close ends it, as never sent.
   */
  private requestSiteHttp1(
    url: URL,
    method: string,
    encoded: Buffer,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    closeSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (closeSignal?.aborted) return Promise.reject(unsentError(CLIENT_CLOSED));
    if (signal?.aborted) return Promise.reject(unsentError('Amber site request aborted'));
    if (!(timeoutMs > 0)) return Promise.reject(unsentError('Amber site request timed out'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error?: unknown, value?: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(clock);
        signal?.removeEventListener('abort', onAbort);
        closeSignal?.removeEventListener('abort', onClose);
        if (error !== undefined) reject(error);
        else resolve(value!);
      };
      /** Ends the call with `error`, then the request: the request's own events come later, and find it settled. */
      const end = (error: Error) => {
        done(error);
        request.destroy(error);
      };
      const onAbort = () => end(safeError('Amber site request aborted'));
      const onClose = () => {
        if (!request.socket) end(unsentError(CLIENT_CLOSED));
      };
      const request = https.request(url, {
        method,
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          Authorization: `Bearer ${this.#config.apiKey}`,
          'Content-Length': String(encoded.length),
          ...(encoded.length ? { 'Content-Type': 'application/json' } : {}),
          'User-Agent': 'computesdk-amber',
        },
        agent: SITE_AGENT,
        timeout: timeoutMs,
      }, (response) => {
        const chunks: Buffer[] = [];
        let length = 0;
        // An answer cut after its head ends with no 'end': it fails with no status, so no create or fork is sent again.
        const interrupted = () => {
          request.destroy();
          done(safeError('Amber site response ended before it was complete'));
        };
        response.once('error', interrupted);
        response.once('aborted', interrupted);
        response.once('close', () => {
          if (!response.complete) interrupted();
        });
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) {
            request.destroy();
            done(safeError('Amber site response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const answer = siteAnswer(response.statusCode ?? 500, Buffer.concat(chunks));
          if ('error' in answer) done(answer.error);
          else done(undefined, answer.value);
        });
      });
      // A wall clock to the call's deadline, over its wait for a socket and an answer that trickles in. `timeout`
      // above ends only a socket that goes quiet. A call still waiting for a socket sent nothing.
      const clock = setTimeout(() => {
        end(request.socket ? safeError('Amber site request timed out') : unsentError('Amber site request timed out'));
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (closeSignal) {
        closeSignal.addEventListener('abort', onClose, { once: true });
        // Once the request has its socket, it may go out: a close then leaves it alone.
        request.once('socket', () => closeSignal.removeEventListener('abort', onClose));
      }
      request.once('timeout', () => request.destroy(safeError('Amber site request timed out')));
      request.once('error', (error) => {
        if ((error as Error).name === 'AmberError') done(error);
        else done(safeError('Amber site could not be reached'));
      });
      if (encoded.length) request.write(encoded);
      request.end();
    });
  }

  /** The session passes of a site answer for a sandbox: `session_passes` when it gives them, else `session_pass`. */
  private seedsFromSite(value: Record<string, unknown>, id: string): { placement: PlacementAnswer; seeds: SessionSeed[] } {
    const token = value.placement_token;
    const pass = value.session_pass;
    if (typeof token !== 'string' || typeof pass !== 'string' || !pass) {
      throw safeError('Amber site returned incomplete session credentials');
    }
    const placement = verifyPlacementToken(token, id, this.#config.passPubkeys);
    // The Door's view of a box leaves its volumes out, and the site's has them: so a sandbox this client did not make
    // is known to hold a volume from its first request.
    if (siteHoldsVolume(value.sandbox)) this.rememberBoxVolume(id);
    const given = value.session_passes;
    const passes = Array.isArray(given) && given.length > 0 && given.length <= MAX_SESSIONS_ASKED
      && given.every((each) => typeof each === 'string' && each.length > 0)
      ? given as string[]
      : [pass];
    const expiresAtMs = seedExpiry(placement, value.session_pass_expires_at);
    return { placement, seeds: passes.map((each) => ({ placement, pass: each, used: false, expiresAtMs })) };
  }

  private cacheCreateSession(value: Record<string, unknown>, id: string): {
    placement: PlacementAnswer;
    seed?: SessionSeed;
  } {
    const token = value.placement_token;
    if (typeof token !== 'string') throw safeError('Amber site returned no signed placement');
    const placement = verifyPlacementToken(token, id, this.#config.passPubkeys);
    const pass = value.session_pass;
    let seed: SessionSeed | undefined;
    if (typeof pass === 'string' && pass) {
      seed = { placement, pass, used: false, expiresAtMs: seedExpiry(placement, value.session_pass_expires_at) };
      this.rememberSession(id, placement, [seed]);
    }
    return { placement, seed };
  }

  private rememberBoxVolume(id: string): void {
    this.#boxVolumes.delete(id);
    this.#boxVolumes.add(id);
    while (this.#boxVolumes.size > MAX_TRACKED_BOXES) {
      const oldest = this.#boxVolumes.values().next().value;
      if (oldest === undefined) break;
      this.#boxVolumes.delete(oldest);
    }
  }

  /** Whether this client knows the sandbox to hold a volume. */
  holdsVolume(id: string): boolean {
    return this.#boxVolumes.has(id);
  }

  /**
   * Notes a sandbox that this client made as a snapshot, or saw as one in a list. A snapshot's labels are set when it
   * is made and never change, so it stays one until it is destroyed.
   */
  rememberKnownSnapshot(id: string): void {
    this.#knownSnapshots.delete(id);
    this.#knownSnapshots.add(id);
    while (this.#knownSnapshots.size > MAX_TRACKED_BOXES) {
      const oldest = this.#knownSnapshots.values().next().value;
      if (oldest === undefined) break;
      this.#knownSnapshots.delete(oldest);
    }
  }

  /** Whether this client made or listed the sandbox as a snapshot, and has not destroyed it since. */
  isKnownSnapshot(id: string): boolean {
    return this.#knownSnapshots.has(id);
  }

  /** Notes whether the host of a sandbox takes `fork-batch`, as its create or fork answer said, and on which machine. */
  private rememberForkBatch(id: string, data: Record<string, unknown>, placement: PlacementAnswer): void {
    this.#boxForkBatch.delete(id);
    if (data.fork_batch !== true) return;
    this.#boxForkBatch.set(id, placement.mid);
    while (this.#boxForkBatch.size > MAX_TRACKED_BOXES) {
      const oldest = this.#boxForkBatch.keys().next().value;
      if (oldest === undefined) break;
      this.#boxForkBatch.delete(oldest);
    }
  }

  private knownHome(id: string): string | undefined {
    return this.#boxCommand.get(id)?.home ?? this.#boxHomes.get(id);
  }

  private rememberBoxCommand(id: string, root: boolean, home: string | undefined): void {
    this.#boxHomes.delete(id);
    const defaults = this.#defaultCommand;
    this.#boxCommand.set(id, root === defaults.root && home === defaults.home ? defaults : { root, home });
  }

  private rememberBoxHome(id: string, homeDir: string): void {
    const command = this.#boxCommand.get(id);
    if (command) {
      if (command.home !== homeDir) this.rememberBoxCommand(id, command.root, homeDir);
      return;
    }
    this.#boxHomes.delete(id);
    this.#boxHomes.set(id, homeDir);
    while (this.#boxHomes.size > MAX_TRACKED_BOXES) {
      const oldest = this.#boxHomes.keys().next().value;
      if (oldest === undefined) break;
      this.#boxHomes.delete(oldest);
    }
  }

  /** Notes a sandbox's latest placement, and adds `seeds` to its unspent passes: those of another placement go. */
  private rememberSession(id: string, placement: PlacementAnswer, seeds: SessionSeed[] = []): void {
    const nowMs = Date.now();
    const now = Math.floor(nowMs / 1_000);
    for (const [knownId, known] of this.#sessions) {
      if (known.placement.exp <= now) this.#sessions.delete(knownId);
    }
    const known = this.#sessions.get(id);
    const same = known !== undefined && this.samePlacement(known.placement, placement);
    const kept = same ? known.seeds.filter((seed) => !seed.used && seed.expiresAtMs > nowMs) : [];
    // When the last upload switched counts only on the same machine.
    const lastUploadSwitchAt = same && known.placement.mid === placement.mid ? known.lastUploadSwitchAt : undefined;
    this.#sessions.delete(id);
    this.#sessions.set(id, {
      placement,
      seeds: [...kept, ...seeds].slice(-MAX_HELD_SEEDS),
      ...(lastUploadSwitchAt === undefined ? {} : { lastUploadSwitchAt }),
    });
    while (this.#sessions.size > MAX_TRACKED_BOXES) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }
  }

  private async door(
    placement: PlacementAnswer,
    timeoutMs = this.#config.timeoutMs,
    signal?: AbortSignal,
    unrefSocket = false,
  ): Promise<tls.TLSSocket> {
    if (signal?.aborted) throw safeError('Amber Door connection aborted, so no request was sent');
    try {
      const socket = this.#dependencies.connectDoor
        ? await this.#dependencies.connectDoor(placement, timeoutMs)
        : await connectPinnedDoor(placement, timeoutMs, signal, unrefSocket);
      if (unrefSocket) socket.unref?.();
      return socket;
    } catch (error) {
      if ((error as Error).name === 'AmberError') throw error;
      throw safeError('Amber Door could not be reached, so no request was sent');
    }
  }

  /** Puts a socket that has just had a whole keep-alive reply into the idle pool for its Door `(sname, host, port, pin)`. */
  private keepDoor(placement: PlacementAnswer, socket: tls.TLSSocket): void {
    if (
      this.#closed
      || socket.destroyed
      || !socket.writable
      || socket.readableEnded
      || socket.readableLength > 0
    ) {
      socket.destroy();
      return;
    }
    const key = doorKey(placement);
    const idle = this.#idleDoors.get(key) ?? [];
    this.#idleDoors.set(key, idle);
    const drop = () => {
      const at = idle.indexOf(entry);
      if (at >= 0) idle.splice(at, 1);
      if (!idle.length && this.#idleDoors.get(key) === idle) this.#idleDoors.delete(key);
      entry.detach();
      socket.destroy();
    };
    // An idle HTTP/1.1 socket that says anything, or ends, is no longer fit to use.
    const timer = setTimeout(drop, DOOR_IDLE_TTL_MS);
    timer.unref();
    const doorHost = `${placement.host}|${placement.port}`;
    const entry: IdleDoor = {
      socket,
      since: Date.now(),
      evict: drop,
      detach: () => {
        const parked = idleOnDoorHost.get(doorHost);
        parked?.delete(entry);
        if (parked && !parked.size) idleOnDoorHost.delete(doorHost);
        clearTimeout(timer);
        socket.removeListener('data', drop);
        socket.removeListener('end', drop);
        socket.removeListener('close', drop);
        socket.removeListener('error', drop);
        socket.ref();
      },
    };
    socket.on('data', drop);
    socket.once('end', drop);
    socket.once('close', drop);
    socket.once('error', drop);
    socket.resume();
    socket.unref();
    idle.push(entry);
    const parked = idleOnDoorHost.get(doorHost) ?? new Set<IdleDoor>();
    idleOnDoorHost.set(doorHost, parked);
    parked.add(entry);
    if (idle.length > MAX_IDLE_PER_DOOR) {
      const oldest = idle.shift()!;
      oldest.detach();
      oldest.socket.destroy();
    }
    capIdleDoorsOnHost(doorHost);
  }

  private takeIdleDoor(placement: PlacementAnswer): tls.TLSSocket | undefined {
    const key = doorKey(placement);
    const idle = this.#idleDoors.get(key);
    while (idle?.length) {
      const entry = idle.pop()!;
      entry.detach();
      if (
        !entry.socket.destroyed
        && entry.socket.writable
        && !entry.socket.readableEnded
        && entry.socket.readableLength === 0
        && Date.now() - entry.since < DOOR_IDLE_TTL_MS
      ) {
        if (!idle.length) this.#idleDoors.delete(key);
        return entry.socket;
      }
      entry.socket.destroy();
    }
    this.#idleDoors.delete(key);
    return undefined;
  }

  /**
   * A socket to the box's Door: a proven one from the idle pool, or a fresh dial. A fresh dial holds one of the
   * Door's unproven slots until `release`, which the caller calls once the first authenticated reply is in.
   */
  private async openDoor(
    placement: PlacementAnswer,
    allowPooled: boolean,
    deadlineMs: number,
    signal?: AbortSignal,
    unrefSocket = false,
  ): Promise<{ socket: tls.TLSSocket; pooled: boolean; release: () => void }> {
    if (signal?.aborted) throw safeError('Amber Door connection aborted, so no request was sent');
    const pooled = allowPooled ? this.takeIdleDoor(placement) : undefined;
    if (pooled) {
      if (unrefSocket) pooled.unref?.();
      return { socket: pooled, pooled: true, release: () => undefined };
    }
    const slotRemMs = deadlineMs - Date.now();
    if (slotRemMs <= 0) throw safeError('Amber Door request timed out');
    const release = await doorSlots(placement).acquire(slotRemMs, signal);
    if (signal?.aborted) {
      release();
      throw safeError('Amber Door connection aborted, so no request was sent');
    }
    const freed = allowPooled ? this.takeIdleDoor(placement) : undefined;
    if (freed) {
      release();
      if (unrefSocket) freed.unref?.();
      return { socket: freed, pooled: true, release: () => undefined };
    }
    const dialRemMs = deadlineMs - Date.now();
    if (dialRemMs <= 0) {
      release();
      throw safeError('Amber Door request timed out');
    }
    try {
      return { socket: await this.door(placement, dialRemMs, signal, unrefSocket), pooled: false, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * One request on a Door socket. A pooled socket that ended before any byte of a reply is redialled once. The Door
   * may still have read that request, so `retriedFromPool` tells the caller that a single-use pass may be spent.
   * `allowPooled` false always dials fresh.
   */
  private async doorRequest(
    placement: PlacementAnswer,
    request: Buffer,
    allowPooled = true,
    timeoutMs = this.#config.timeoutMs,
    signal?: AbortSignal,
    unrefSocket = false,
  ): Promise<{ reply: HttpReply; socket: tls.TLSSocket; retriedFromPool: boolean }> {
    const deadlineMs = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      if (deadlineMs - Date.now() <= 0) throw safeError('Amber Door request timed out');
      const door = await this.openDoor(placement, allowPooled, deadlineMs, signal, unrefSocket);
      try {
        const exchangeRemMs = deadlineMs - Date.now();
        if (exchangeRemMs <= 0) throw safeError('Amber Door request timed out');
        const reply = await rawExchange(door.socket, request, exchangeRemMs, signal);
        return { reply, socket: door.socket, retriedFromPool: attempt > 0 };
      } catch (error) {
        door.socket.destroy();
        if (!signal?.aborted && door.pooled && attempt === 0 && (error as { code?: string }).code === 'no_reply') continue;
        throw error;
      } finally {
        door.release();
      }
    }
  }

  private async hostPassRequest(
    placement: PlacementAnswer,
    pass: string,
    method: string,
    target: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
    keepIdle = true,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      unrefSocket?: boolean;
      bindSession?: { id: string; epoch: number; seed?: SessionSeed };
    } = {},
  ): Promise<{ reply: HttpReply; sessionParked: boolean }> {
    const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const seed = keepIdle ? options.bindSession?.seed : undefined;
    // Unbound Door sockets keyed by `(sname, host, port, pin, nextPin)` can carry the next create, fork or delete on
    // the same host without a fresh TCP + TLS handshake.
    const { reply, socket, retriedFromPool } = await this.doorRequest(
      placement,
      buildRawRequest({
        method,
        target,
        host: placement.sname,
        body: raw,
        authorization: `AmberPass ${pass}`,
        idempotencyKey,
        sessionPass: seed && !seed.used ? seed.pass : undefined,
      }),
      true,
      options.timeoutMs ?? this.#config.timeoutMs,
      options.signal,
      options.unrefSocket ?? false,
    );
    const boundValues = reply.headers['x-amber-session-bound'];
    const sessionBound = Boolean(
      seed
      && reply.status >= 200
      && reply.status < 300
      && boundValues?.length === 1
      && boundValues[0] === '1',
    );
    // A pooled redial after `no_reply` may have spent `seed.pass` on the first socket, so we never reuse that seed.
    if ((sessionBound || retriedFromPool) && seed) seed.used = true;
    const reusable = keepIdle
      && canKeepHttpReply(reply)
      && !socket.destroyed
      && socket.writable
      && socket.readableLength === 0;
    // A sequence-91+ Door binds the create/fork socket directly to a session; older Doors leave it as an idle Door socket.
    if (reusable) {
      if (sessionBound && options.bindSession) {
        this.parkReadySession(options.bindSession.id, options.bindSession.epoch, placement, socket, true);
        return { reply, sessionParked: true };
      }
      this.keepDoor(placement, socket);
    } else {
      socket.destroy();
    }
    return { reply, sessionParked: false };
  }

  private hasColdWakeHint(value: Record<string, unknown>): boolean {
    if (typeof value.wake_pass === 'string' && value.wake_pass.length > 0) return true;
    const sb = value.sandbox;
    if (sb && typeof sb === 'object' && !Array.isArray(sb)) {
      const state = (sb as Record<string, unknown>).state;
      if (state === 'sleeping' || state === 'cold' || state === 'asleep') return true;
    }
    return false;
  }

  private epochOf(id: string): number {
    return this.#boxEpochs.get(id) ?? 0;
  }

  private bumpEpoch(id: string): number {
    const next = ++this.#nextEpoch;
    this.#boxEpochs.delete(id);
    this.#boxEpochs.set(id, next);
    this.pruneBoxEpochs();
    return next;
  }

  private pruneBoxEpochs(): void {
    if (this.#boxEpochs.size <= MAX_TRACKED_BOXES) return;
    for (const id of this.#boxEpochs.keys()) {
      if (this.#boxEpochs.size <= MAX_TRACKED_BOXES) break;
      if (this.#activeBoxOps.has(id) || this.#readySessions.has(id) || this.#prewarmJobs.has(id)) continue;
      this.#boxEpochs.delete(id);
    }
  }

  private beginBoxOp(id: string): () => void {
    this.#activeBoxOps.set(id, (this.#activeBoxOps.get(id) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const count = this.#activeBoxOps.get(id);
      if (count === undefined || count <= 1) this.#activeBoxOps.delete(id);
      else this.#activeBoxOps.set(id, count - 1);
      this.pruneBoxEpochs();
    };
  }

  /** Drops cached credentials and prewarmed sessions for one sandbox while keeping unbound host-keyed `#idleDoors`. */
  private evictSandbox(id: string): void {
    this.bumpEpoch(id);
    this.#prewarmJobs.delete(id);
    const controllers = this.#prewarmControllers.get(id);
    if (controllers) {
      this.#prewarmControllers.delete(id);
      for (const controller of controllers) controller.abort();
    }
    this.#sessions.delete(id);
    // Short operations that wait for a lane bind sessions of their own, as the sandbox's state starts again.
    const lanes = this.#lanes.get(id);
    this.#lanes.delete(id);
    for (const wake of lanes?.waiting.splice(0) ?? []) wake(null);
    const ready = this.#readySessions.get(id);
    this.#readySessions.delete(id);
    for (const parked of ready ?? []) {
      parked.idleEntry.detach();
      parked.socket.destroy();
    }
    this.pruneBoxEpochs();
  }

  private parkReadySession(
    id: string,
    epoch: number,
    placement: PlacementAnswer,
    socket: tls.TLSSocket,
    allowWhenPrewarmDisabled = false,
  ): void {
    const maxReady = allowWhenPrewarmDisabled
      ? Math.max(MAX_REUSABLE_LANES_PER_BOX, this.#config.prewarmSessions)
      : this.#config.prewarmSessions;
    if (
      this.#closed
      || this.epochOf(id) !== epoch
      || maxReady <= 0
      || placement.exp < Math.floor(Date.now() / 1000) + 5
      || socket.destroyed
      || !socket.writable
      || socket.readableEnded
      || socket.readableLength > 0
    ) {
      socket.destroy();
      return;
    }
    const list = this.#readySessions.get(id) ?? [];
    this.#readySessions.set(id, list);
    const doorHost = `${placement.host}|${placement.port}`;
    const drop = () => {
      const at = list.indexOf(parked);
      if (at >= 0) list.splice(at, 1);
      if (!list.length && this.#readySessions.get(id) === list) this.#readySessions.delete(id);
      idleEntry.detach();
      socket.destroy();
    };
    const timer = setTimeout(drop, DOOR_IDLE_TTL_MS);
    timer.unref();
    const idleEntry: IdleDoor = {
      socket,
      since: Date.now(),
      evict: drop,
      detach: () => {
        const hostParked = idleOnDoorHost.get(doorHost);
        hostParked?.delete(idleEntry);
        if (hostParked && !hostParked.size) idleOnDoorHost.delete(doorHost);
        clearTimeout(timer);
        socket.removeListener('data', drop);
        socket.removeListener('end', drop);
        socket.removeListener('close', drop);
        socket.removeListener('error', drop);
        socket.ref();
      },
    };
    const parked: ParkedSession = { socket, placement, since: idleEntry.since, idleEntry };
    socket.on('data', drop);
    socket.once('end', drop);
    socket.once('close', drop);
    socket.once('error', drop);
    socket.resume();
    socket.unref();
    list.push(parked);
    const hostParked = idleOnDoorHost.get(doorHost) ?? new Set<IdleDoor>();
    idleOnDoorHost.set(doorHost, hostParked);
    hostParked.add(idleEntry);
    while (list.length > maxReady) {
      const oldest = list.shift()!;
      oldest.idleEntry.detach();
      oldest.socket.destroy();
    }
    capIdleDoorsOnHost(doorHost);
  }

  private samePlacement(a: PlacementAnswer, b: PlacementAnswer): boolean {
    return a.gen === b.gen && doorKey(a) === doorKey(b);
  }

  private takeReadySession(id: string): { socket: tls.TLSSocket; placement: PlacementAnswer } | undefined {
    const list = this.#readySessions.get(id);
    if (!list) return undefined;
    const nowMs = Date.now();
    const nowUnix = Math.floor(nowMs / 1000);
    const current = this.#sessions.get(id)?.placement;
    while (list.length) {
      const parked = list.shift()!;
      parked.idleEntry.detach();
      if (
        !parked.socket.destroyed
        && parked.socket.writable
        && parked.socket.readableLength === 0
        && nowMs - parked.since < DOOR_IDLE_TTL_MS
        && parked.placement.exp >= nowUnix + 5
        && (!current || this.samePlacement(current, parked.placement))
      ) {
        if (!list.length) this.#readySessions.delete(id);
        return { socket: parked.socket, placement: parked.placement };
      }
      parked.socket.destroy();
    }
    this.#readySessions.delete(id);
    return undefined;
  }

  private async sessionSeedForPrewarm(
    id: string,
    epoch: number,
    signal: AbortSignal,
    repeatUpload = false,
  ): Promise<SessionSeed | null> {
    if (this.#closed || signal.aborted || this.epochOf(id) !== epoch) return null;
    // A background caller never wakes a sleeping or cold sandbox: it gets no pass for one.
    const got = await this.acquireSeed(id, this.#config.timeoutMs, true, signal, repeatUpload);
    if (!got || this.#closed || signal.aborted || this.epochOf(id) !== epoch) return null;
    return got.seed;
  }

  private async prewarmOne(
    id: string,
    job: PrewarmJob,
  ): Promise<{ socket: tls.TLSSocket; placement: PlacementAnswer } | null> {
    const endBoxOp = this.beginBoxOp(id);
    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await this.#prewarmSlots.acquire(undefined, job.controller.signal);
      if (this.#closed || job.controller.signal.aborted || this.epochOf(id) !== job.epoch || this.prewarmTarget() === 0) return null;
      job.started = true;
      const seed = await this.sessionSeedForPrewarm(id, job.epoch, job.controller.signal, job.repeatUpload);
      if (
        !seed || this.#closed || job.controller.signal.aborted || this.epochOf(id) !== job.epoch || this.prewarmTarget() === 0
      ) return null;
      const { reply, socket } = await this.doorRequest(seed.placement, buildRawRequest({
        method: 'POST',
        target: '/v1/sessions',
        host: seed.placement.sname,
        authorization: `AmberPass ${seed.pass}`,
      }), true, this.#config.timeoutMs, job.controller.signal);
      if (reply.status !== 201 || this.#closed || job.controller.signal.aborted || this.epochOf(id) !== job.epoch) {
        socket.destroy();
        return null;
      }
      this.noteCopyZstd(seed.placement, answerData(reply));
      if (job.claimed) return { socket, placement: seed.placement };
      this.parkReadySession(id, job.epoch, seed.placement, socket);
      return null;
    } catch {
      return null;
    } finally {
      releaseSlot?.();
      const controllers = this.#prewarmControllers.get(id);
      if (controllers) {
        controllers.delete(job.controller);
        if (!controllers.size) this.#prewarmControllers.delete(id);
      }
      const jobs = this.#prewarmJobs.get(id);
      if (jobs) {
        jobs.delete(job);
        if (!jobs.size) this.#prewarmJobs.delete(id);
      }
      endBoxOp();
    }
  }

  private prewarmTarget(): number {
    const { prewarmSessions, prewarmSessionsExplicit } = this.#config;
    if (prewarmSessionsExplicit) return prewarmSessions;
    let tracked = this.#boxCommand.size + this.#boxHomes.size;
    if (tracked > MAX_ADAPTIVE_PREWARM_BOXES || this.#sessions.size > MAX_ADAPTIVE_PREWARM_BOXES) return 0;
    for (const id of this.#sessions.keys()) {
      if (!this.#boxCommand.has(id) && !this.#boxHomes.has(id) && ++tracked > MAX_ADAPTIVE_PREWARM_BOXES) return 0;
    }
    return prewarmSessions;
  }

  private schedulePrewarm(id: string, requestedTarget = this.#config.prewarmSessions, repeatUpload = false): void {
    const target = Math.min(requestedTarget, this.prewarmTarget());
    if (this.#closed || target <= 0) return;
    const ready = this.#readySessions.get(id)?.length ?? 0;
    const inflight = this.#prewarmJobs.get(id)?.size ?? 0;
    const needed = target - ready - inflight;
    if (needed <= 0) return;
    const epoch = this.epochOf(id);
    let jobs = this.#prewarmJobs.get(id);
    if (!jobs) {
      jobs = new Set<PrewarmJob>();
      this.#prewarmJobs.set(id, jobs);
    }
    let controllers = this.#prewarmControllers.get(id);
    if (!controllers) {
      controllers = new Set<AbortController>();
      this.#prewarmControllers.set(id, controllers);
    }
    for (let i = 0; i < needed; i += 1) {
      const controller = new AbortController();
      controllers.add(controller);
      const job: PrewarmJob = { epoch, repeatUpload, controller, started: false, claimed: false, promise: Promise.resolve(null) };
      jobs.add(job);
      job.promise = this.prewarmOne(id, job);
    }
  }

  private async sessionSeed(id: string, timeoutMs = this.#config.timeoutMs): Promise<{ seed: SessionSeed; fromCache: boolean }> {
    // Only a background caller gets null.
    return (await this.acquireSeed(id, timeoutMs))!;
  }

  /** Takes one unspent session pass that the client holds for a sandbox, and marks it spent. */
  private takeSeed(id: string): SessionSeed | undefined {
    const seeds = this.#sessions.get(id)?.seeds;
    const nowMs = Date.now();
    while (seeds?.length) {
      const seed = seeds.shift()!;
      if (!seed.used && seed.expiresAtMs > nowMs) {
        seed.used = true;
        return seed;
      }
    }
    return undefined;
  }

  /**
   * One session pass for a sandbox, spent by this caller alone. A pass the client holds goes first. Otherwise the
   * callers that find none in one turn share one `GET /api/v1/sandboxes/{id}`. It asks for a pass for each of them, and
   * at least MIN_SESSIONS_ASKED, with `?sessions=N`, when more than one waits. The passes beyond them are held for the
   * next callers. A caller that leaves, by its timeout or its signal, leaves the request to the others. A site that
   * gives one pass for `?sessions=N` is from before it: then each caller asks alone, as before. A closed client asks for
   * none: a background caller gets null, and any other fails.
   */
  private acquireSeed(
    id: string,
    timeoutMs: number,
    background = false,
    signal?: AbortSignal,
    repeatUpload = false,
  ): Promise<{ seed: SessionSeed; fromCache: boolean } | null> {
    if (this.#closed) return background ? Promise.resolve(null) : Promise.reject(safeError(CLIENT_CLOSED));
    const held = this.takeSeed(id);
    if (held) return Promise.resolve({ seed: held, fromCache: true });
    if (signal?.aborted) return Promise.reject(safeError('Amber site request aborted'));
    return new Promise((resolve, reject) => {
      let done = false;
      const end = () => {
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.leaveRefill(waiter);
      };
      const waiter: SeedWaiter = {
        background,
        repeatUpload,
        deadlineMs: Date.now() + timeoutMs,
        give: (seed) => {
          if (done) return;
          end();
          resolve(seed && { seed, fromCache: false });
        },
        fail: (error) => {
          if (done) return;
          end();
          reject(error);
        },
      };
      const onAbort = () => waiter.fail(safeError('Amber site request aborted'));
      const timer = setTimeout(() => waiter.fail(safeError('Amber site request timed out')), timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.joinRefill(id, waiter);
    });
  }

  /** Puts a waiter on the sandbox's shared request for passes: the one of its epoch, or a new one sent in a microtask. */
  private joinRefill(id: string, waiter: SeedWaiter): void {
    if (this.#closed) {
      if (waiter.background) waiter.give(null);
      else waiter.fail(safeError(CLIENT_CLOSED));
      return;
    }
    const epoch = this.epochOf(id);
    if (this.#siteGivesSessions === false) {
      const alone: SeedRefill = { epoch, waiters: [waiter] };
      waiter.refill = alone;
      void this.sendRefill(id, alone);
      return;
    }
    let refill = this.#seedRefills.get(id);
    if (!refill || refill.epoch !== epoch) {
      const fresh: SeedRefill = { epoch, waiters: [] };
      this.#seedRefills.set(id, fresh);
      queueMicrotask(() => void this.sendRefill(id, fresh));
      refill = fresh;
    }
    waiter.refill = refill;
    refill.waiters.push(waiter);
  }

  /** Ends a request for passes as its client closes: it is aborted, and its waiters get no pass. */
  private endRefill(refill: SeedRefill): void {
    refill.controller?.abort();
    for (const waiter of refill.waiters.splice(0)) {
      waiter.refill = undefined;
      if (waiter.background) waiter.give(null);
      else waiter.fail(safeError(CLIENT_CLOSED));
    }
  }

  /** Takes a waiter off its request, and aborts the request once no one waits for it. */
  private leaveRefill(waiter: SeedWaiter): void {
    const refill = waiter.refill;
    waiter.refill = undefined;
    if (!refill) return;
    const at = refill.waiters.indexOf(waiter);
    if (at >= 0) refill.waiters.splice(at, 1);
    if (!refill.waiters.length) refill.controller?.abort();
  }

  /**
   * Sends a shared request for passes, and hands one to each of its waiters: callers in the foreground first, then
   * prewarms, each in the order they came. The request leaves the sandbox's slot as it goes out, so a caller that comes
   * later starts the next one, with its own timeout, rather than wait behind this one.
   */
  private async sendRefill(id: string, refill: SeedRefill): Promise<void> {
    if (this.#seedRefills.get(id) === refill) this.#seedRefills.delete(id);
    if (!refill.waiters.length || this.#closed) {
      this.endRefill(refill);
      return;
    }
    const count = refill.waiters.length;
    // The prewarm after a repeat upload asks for MIN_SESSIONS_ASKED as well, so the next uploads find passes held. A
    // prewarm after a lone upload asks for one.
    const many = this.#siteGivesSessions !== false
      && (count > 1 || refill.waiters.some((waiter) => waiter.background && Boolean(waiter.repeatUpload)));
    const asked = many ? Math.min(MAX_SESSIONS_ASKED, Math.max(count, MIN_SESSIONS_ASKED)) : 1;
    const controller = new AbortController();
    refill.controller = controller;
    this.#refillsOut.add(refill);
    const timeoutMs = Math.max(1, Math.max(...refill.waiters.map((waiter) => waiter.deadlineMs)) - Date.now());
    const target = `/api/v1/sandboxes/${encodeURIComponent(id)}${asked > 1 ? `?sessions=${asked}` : ''}`;
    let reply: Record<string, unknown> | undefined;
    let failure: unknown;
    try {
      reply = await this.requestSite('GET', target, undefined, controller.signal, timeoutMs);
    } catch (error) {
      failure = error;
    }
    this.#refillsOut.delete(refill);
    const waiters = refill.waiters.splice(0);
    for (const waiter of waiters) waiter.refill = undefined;
    // close() already ended this request's waiters. A request whose last waiter left holds none of the passes it got.
    if (this.#closed || !waiters.length || controller.signal.aborted) return;
    let answer: ReturnType<AmberClient['seedsFromSite']> | undefined;
    if (reply) {
      try {
        answer = this.seedsFromSite(reply, id);
      } catch (error) {
        failure = error;
      }
    }
    if (!reply || !answer) {
      for (const waiter of waiters) waiter.fail(failure);
      return;
    }
    const cold = this.hasColdWakeHint(reply);
    const given = reply.session_passes;
    if (asked > 1 && !cold) this.#siteGivesSessions = Array.isArray(given) && given.length > 1;
    const moved = this.epochOf(id) !== refill.epoch;
    const { placement, seeds } = answer;
    const leftover: SeedWaiter[] = [];
    for (const waiter of [...waiters.filter((each) => !each.background), ...waiters.filter((each) => each.background)]) {
      if (waiter.background && (cold || moved)) {
        waiter.give(null);
        continue;
      }
      const seed = seeds.shift();
      if (!seed) {
        leftover.push(waiter);
        continue;
      }
      seed.used = true;
      waiter.give(seed);
    }
    // A pass of a cold sandbox is never held: a later prewarm would spend it and wake the sandbox.
    if (!moved && !cold) this.rememberSession(id, placement, seeds);
    // Waiters that found no pass left, as when the site gave one, ask again together.
    for (const waiter of leftover) this.joinRefill(id, waiter);
  }

  /** Aborts the prewarms of a sandbox, at its epoch, that wait for a slot and have not started. */
  private dropUnstartedPrewarms(id: string): void {
    const jobs = this.#prewarmJobs.get(id);
    if (!jobs) return;
    const epoch = this.epochOf(id);
    for (const job of jobs) {
      if (job.started || job.claimed || job.epoch !== epoch) continue;
      jobs.delete(job);
      job.controller.abort();
    }
    if (!jobs.size) this.#prewarmJobs.delete(id);
  }

  private async boundSession(id: string): Promise<BoundSession> {
    const deadlineMs = Date.now() + this.#config.timeoutMs;
    const ready = this.takeReadySession(id);
    if (ready) {
      return { socket: ready.socket, placement: ready.placement, fromCache: true };
    }
    const jobs = this.#prewarmJobs.get(id);
    if (jobs?.size) {
      const epoch = this.epochOf(id);
      for (const job of jobs) {
        if (job.started && !job.claimed && job.epoch === epoch) {
          job.claimed = true;
          jobs.delete(job);
          if (!jobs.size) this.#prewarmJobs.delete(id);
          const remMs = deadlineMs - Date.now();
          if (remMs <= 0) {
            job.controller.abort();
            job.promise.then((late) => late?.socket.destroy(), () => undefined);
            throw safeError('Amber Door request timed out');
          }
          const handoff = await new Promise<{ socket: tls.TLSSocket; placement: PlacementAnswer } | null>((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              job.controller.abort();
              job.promise.then((late) => late?.socket.destroy(), () => undefined);
              reject(safeError('Amber Door request timed out'));
            }, remMs);
            timer.unref?.();
            job.promise.then(
              (val) => {
                if (settled) {
                  val?.socket.destroy();
                  return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(val);
              },
              () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(null);
              },
            );
          });
          const current = this.#sessions.get(id)?.placement;
          if (
            handoff
            && !this.#closed
            && this.epochOf(id) === epoch
            && (!current || this.samePlacement(current, handoff.placement))
            && !handoff.socket.destroyed
            && handoff.socket.writable
            && handoff.socket.readableLength === 0
            && handoff.placement.exp >= Math.floor(Date.now() / 1000) + 5
          ) {
            handoff.socket.ref();
            return { socket: handoff.socket, placement: handoff.placement, fromCache: true };
          }
          handoff?.socket.destroy();
          break;
        }
      }
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) throw safeError('Amber Door request timed out');
    // This caller binds a session of its own: a prewarm of the sandbox that has not started would only fetch one more.
    this.dropUnstartedPrewarms(id);
    const { seed, fromCache } = await this.sessionSeed(id, remainingMs);
    const dialTimeoutMs = deadlineMs - Date.now();
    if (dialTimeoutMs <= 0) throw safeError('Amber Door request timed out');
    const { reply, socket, retriedFromPool } = await this.doorRequest(seed.placement, buildRawRequest({
      method: 'POST',
      target: '/v1/sessions',
      host: seed.placement.sname,
      authorization: `AmberPass ${seed.pass}`,
    }), true, dialTimeoutMs);
    try {
      if (reply.status !== 201) {
        // A session pass is single-use: a pooled socket that dropped may have spent it before the replay.
        if (isMoved(reply) || ((fromCache || retriedFromPool) && reply.status === 401)) throw new RefreshSessionError();
        throw doorReplyError(reply);
      }
      this.noteCopyZstd(seed.placement, answerData(reply));
      return { socket, placement: seed.placement, fromCache };
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  /** Whether the sandbox's Door is known to be older than PLC-22: its streams switch, so none is short. */
  private switchesOnly(id: string): boolean {
    const placement = this.#sessions.get(id)?.placement;
    return placement !== undefined && this.#switchOnlyDoors.has(placement.mid);
  }

  /** The lanes of a sandbox at its epoch, made when there are none. */
  private lanesOf(id: string, epoch: number): BoxLanes {
    let lanes = this.#lanes.get(id);
    if (!lanes || lanes.epoch !== epoch) {
      lanes = { epoch, active: 0, waiting: [] };
      this.#lanes.set(id, lanes);
    }
    return lanes;
  }

  /**
   * A session for a short operation: a ready one, else one bound while fewer than MAX_REUSABLE_LANES_PER_BOX short
   * operations of the sandbox hold or bind one. Past that, the operation waits for one of them to hand its connection
   * over, for at most LANE_WAIT_MS, and then binds a session of its own. It counts in `lanes.active` from here on.
   */
  private async laneSession(id: string, lanes: BoxLanes): Promise<BoundSession> {
    const ready = this.takeReadySession(id);
    if (ready) {
      lanes.active += 1;
      return { socket: ready.socket, placement: ready.placement, fromCache: true };
    }
    if (lanes.active >= MAX_REUSABLE_LANES_PER_BOX && !this.#closed && this.#lanes.get(id) === lanes) {
      const handed = await new Promise<BoundSession | null>((resolve) => {
        const wake = (bound: BoundSession | null) => {
          clearTimeout(timer);
          resolve(bound);
        };
        const timer = setTimeout(() => {
          const at = lanes.waiting.indexOf(wake);
          if (at >= 0) lanes.waiting.splice(at, 1);
          resolve(null);
        }, LANE_WAIT_MS);
        timer.unref?.();
        lanes.waiting.push(wake);
      });
      // A handed session keeps the count of the operation that handed it over.
      if (handed) return handed;
    }
    lanes.active += 1;
    try {
      return await this.boundSession(id);
    } catch (error) {
      this.leaveLane(id, lanes);
      throw error;
    }
  }

  /** Ends a short operation's hold on a lane: the first waiter, if any, binds a session of its own. */
  private leaveLane(id: string, lanes: BoxLanes): void {
    lanes.active -= 1;
    if (lanes.active < MAX_REUSABLE_LANES_PER_BOX) lanes.waiting.shift()?.(null);
    if (lanes.active <= 0 && !lanes.waiting.length && this.#lanes.get(id) === lanes) this.#lanes.delete(id);
  }

  /** Hands a kept session to the first short operation that waits for one at the same epoch. */
  private handOff(id: string, lanes: BoxLanes, bound: BoundSession): boolean {
    if (this.#closed || this.epochOf(id) !== lanes.epoch || !lanes.waiting.length) return false;
    // The same health that a parked session needs (parkReadySession).
    const { socket, placement } = bound;
    if (
      placement.exp < Math.floor(Date.now() / 1000) + 5
      || socket.destroyed
      || !socket.writable
      || socket.readableEnded
      || socket.readableLength > 0
    ) return false;
    const wake = lanes.waiting.shift();
    if (!wake) return false;
    wake({ socket: bound.socket, placement: bound.placement, fromCache: true });
    return true;
  }

  /**
   * Runs `operation` on a session of the sandbox, and binds the session again once if the first one turned out stale.
   * With `short`, the operation shares the sandbox's lanes (laneSession): it must be short and leave its connection
   * reusable, as a request or a stream in one body does.
   */
  private async withSession<T>(
    id: string,
    operation: (socket: tls.TLSSocket, placement: PlacementAnswer, fromCache: boolean) => Promise<T>,
    reusable?: (result: T) => boolean,
    short = false,
  ): Promise<T> {
    boxId(id);
    const endBoxOp = this.beginBoxOp(id);
    try {
      let fallbackRetried = false;
      for (let attempt = 0; attempt < 2;) {
        const epoch = this.epochOf(id);
        const lanes = short ? this.lanesOf(id, epoch) : undefined;
        let bound: BoundSession | undefined;
        let inLane = false;
        try {
          if (lanes) {
            bound = await this.laneSession(id, lanes);
            inLane = true;
          } else {
            bound = await this.boundSession(id);
          }
          const result = await operation(bound.socket, bound.placement, bound.fromCache);
          const current = this.#sessions.get(id)?.placement;
          let handed = false;
          if (reusable?.(result) && (!current || this.samePlacement(current, bound.placement))) {
            if (lanes && this.handOff(id, lanes, bound)) {
              inLane = false;
              handed = true;
            } else {
              this.parkReadySession(id, epoch, bound.placement, bound.socket, true);
            }
            bound = undefined;
          }
          // A session handed to the next operation stays in use: the sandbox needs no prewarm for it.
          if (!handed && this.epochOf(id) === epoch) this.schedulePrewarm(id);
          return result;
        } catch (error) {
          if (error instanceof FallbackUpgradeError && !fallbackRetried) {
            fallbackRetried = true;
            continue;
          }
          // A second stale session ends the loop, with an error that says so.
          if (error instanceof RefreshSessionError) {
            this.evictSandbox(id);
            attempt += 1;
            continue;
          }
          throw error;
        } finally {
          bound?.socket.destroy();
          if (lanes && inLane) this.leaveLane(id, lanes);
        }
      }
      throw safeError('Amber sandbox moved while refreshing its session');
    } finally {
      endBoxOp();
    }
  }

  private async sessionHttp(
    id: string,
    method: string,
    target: string,
    body?: Record<string, unknown>,
  ): Promise<HttpReply> {
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return this.withSession(id, async (socket, placement, fromCache) => {
      const reply = await rawExchange(
        socket,
        buildRawRequest({ method, target, host: placement.sname, body: encoded }),
        this.#config.timeoutMs,
      );
      if (isMoved(reply) || (fromCache && reply.status === 401)) throw new RefreshSessionError();
      return reply;
    }, canKeepHttpReply, true);
  }

  private async sessionFrames(
    id: string,
    target: string,
    body: Record<string, unknown>,
    input?: Buffer,
    options: FrameStreamOptions & { timeoutMs?: number | null; copyZstd?: 'in' | 'out' } = {},
  ): Promise<FrameStreamResult> {
    const timeoutMs = options.timeoutMs === undefined ? this.#config.timeoutMs : options.timeoutMs;
    // A copy goes packed with zstd to a Door that said it takes it (copy_zstd), and as it is to any other.
    const codec = options.copyZstd ? this.zstd : undefined;
    const plainStart = Buffer.from(JSON.stringify(body));
    const zstdStart = codec ? Buffer.from(JSON.stringify({ ...body, compression: 'zstd' })) : plainStart;
    let packedOnce: PackedInput | undefined;
    const packed = () => (codec && input ? (packedOnce ??= new PackedInput(input, codec, zstdStart)) : undefined);
    const packs = (placement: PlacementAnswer | undefined) => codec !== undefined && placement !== undefined
      && this.#copyZstdDoors.has(placement.mid);
    // On a Door known to take zstd, an input is short when it packs into one request body.
    const known = packs(this.#sessions.get(id)?.placement) ? packed() : undefined;
    const short = (known ? known.bodySize !== undefined : framedSize(plainStart, input) !== undefined)
      && !this.switchesOnly(id);
    let forceUpgrade = false;
    return this.withSession(id, async (socket, placement, fromCache) => {
      let zstd = packs(placement);
      for (;;) {
        const start = zstd ? zstdStart : plainStart;
        const packedInput = zstd ? packed() : undefined;
        const streamOptions = zstd && codec && options.copyZstd === 'out' ? { ...options, unpackStdout: codec.unpack } : options;
        // A stream that fits in one request body goes in it, so the connection and its session serve the next request.
        const framed = this.#switchOnlyDoors.has(placement.mid) || forceUpgrade
          ? undefined
          : packedInput ? packedInput.body() : framesInBody(start, input);
        if (framed) {
          const reply = await rawExchange(socket, buildRawRequest({
            method: 'POST',
            target,
            host: placement.sname,
            body: framed,
            contentType: FRAMES_TYPE,
          }), this.#config.timeoutMs, undefined, true);
          if (reply.status === 200 && hasFramesType(reply.headers)) {
            if (!isChunked(reply.headers)) throw safeError('Amber Door answered a stream without chunked encoding');
            // The Door took the body: its input is the bytes in `framed`, after the start frame.
            if (packedInput) packedInput.markSent(packedInput.slices);
            else if (options.onInputSent) eachInputPiece(framed, 5 + start.length, 0, options.onInputSent);
            return runFrameStream(socket, reply.earlyBytes, packedInput, timeoutMs, streamOptions, { keep: keepsConnection(reply) });
          }
          if (isMoved(reply) || (fromCache && reply.status === 401)) throw new RefreshSessionError();
          if (zstd && refusesCompression(reply)) {
            // A Door that went back to before copy_zstd: the copy goes again as it is, as do the next ones to it.
            this.#copyZstdDoors.delete(placement.mid);
            zstd = false;
            if (!keepsConnection(reply) || reply.earlyBytes.length) throw new RetryPlainCopy();
            continue;
          }
          if (!asksForSwitch(reply)) throw doorReplyError(reply);
          // A Door older than PLC-22: this stream and the next ones to it switch to frames.
          this.#switchOnlyDoors.add(placement.mid);
          if (!keepsConnection(reply) || reply.earlyBytes.length) throw new RefreshSessionError();
        }
        const canTryChunked = !forceUpgrade
          && !this.#switchOnlyDoors.has(placement.mid)
          && !this.#noChunkedFrameDoors.has(placement.mid)
          && Boolean(input?.length)
          && (input?.length ?? 0) <= MAX_CHUNKED_COPY_IN_BYTES
          && start.length <= MAX_FRAME_BYTES;
        if (canTryChunked) {
          const inFlightProbe = !this.#chunkedFrameDoors.has(placement.mid)
            ? this.#chunkedFrameProbes.get(placement.mid)
            : undefined;
          if (inFlightProbe) await inFlightProbe;
        }
        if (
          !forceUpgrade
          && !this.#switchOnlyDoors.has(placement.mid)
          && !this.#noChunkedFrameDoors.has(placement.mid)
          && Boolean(input?.length)
          && (input?.length ?? 0) <= MAX_CHUNKED_COPY_IN_BYTES
          && start.length <= MAX_FRAME_BYTES
        ) {
          let finishProbe: (() => void) | undefined;
          if (!this.#chunkedFrameDoors.has(placement.mid) && !this.#chunkedFrameProbes.has(placement.mid)) {
            const probe = new Promise<void>((resolve) => {
              finishProbe = () => {
                if (this.#chunkedFrameProbes.get(placement.mid) === probe) {
                  this.#chunkedFrameProbes.delete(placement.mid);
                }
                resolve();
              };
            });
            this.#chunkedFrameProbes.set(placement.mid, probe);
          }
          let reply: HttpReply;
          try {
            reply = await rawExchange(socket, buildRawRequest({
              method: 'POST',
              target,
              host: placement.sname,
              body: encodeStartFrame(start),
              contentType: FRAMES_TYPE,
              chunked: true,
            }), this.#config.timeoutMs, undefined, true);
          } finally {
            finishProbe?.();
          }
          if (reply.status === 200 && hasFramesType(reply.headers)) {
            if (!isChunked(reply.headers)) throw safeError('Amber Door answered a stream without chunked encoding');
            if (!this.#closed) this.#chunkedFrameDoors.add(placement.mid);
            return runFrameStream(
              socket,
              reply.earlyBytes,
              packedInput ?? input,
              timeoutMs,
              streamOptions,
              { keep: keepsConnection(reply), chunkedRequest: true },
            );
          }
          if (isMoved(reply) || (fromCache && reply.status === 401)) throw new RefreshSessionError();
          if (zstd && refusesCompression(reply)) {
            this.#copyZstdDoors.delete(placement.mid);
            throw new RetryPlainCopy();
          }
          if (refusesChunkedFrames(reply)) {
            if (!this.#closed) {
              if (asksForSwitch(reply)) this.#switchOnlyDoors.add(placement.mid);
              if (!this.#chunkedFrameDoors.has(placement.mid) || reply.status !== 413) {
                this.#chunkedFrameDoors.delete(placement.mid);
                this.#noChunkedFrameDoors.add(placement.mid);
              }
            }
            forceUpgrade = true;
            throw new FallbackUpgradeError();
          }
          throw doorReplyError(reply);
        }
        const reply = await rawExchange(socket, buildRawRequest({
          method: 'POST',
          target,
          host: placement.sname,
          body: start,
          upgrade: true,
        }), this.#config.timeoutMs);
        if (reply.status !== 101) {
          if (isMoved(reply) || (fromCache && reply.status === 401)) throw new RefreshSessionError();
          if (zstd && refusesCompression(reply)) {
            this.#copyZstdDoors.delete(placement.mid);
            zstd = false;
            if (!keepsConnection(reply) || reply.earlyBytes.length) throw new RetryPlainCopy();
            continue;
          }
          throw doorReplyError(reply);
        }
        // The switch uses this connection up. During a large upload, get the next session ready in the background. An
        // upload that comes soon after another on this placement is a repeat upload (REPEAT_UPLOAD_MS).
        if (input?.length) {
          const known = this.#sessions.get(id);
          const same = known !== undefined && known.placement.mid === placement.mid && this.samePlacement(known.placement, placement);
          const now = performance.now();
          const repeatUpload = same && known.lastUploadSwitchAt !== undefined && now - known.lastUploadSwitchAt <= REPEAT_UPLOAD_MS;
          if (same) known.lastUploadSwitchAt = now;
          this.schedulePrewarm(id, this.#config.prewarmSessions, repeatUpload);
        }
        return runFrameStream(socket, reply.earlyBytes, packedInput ?? input, timeoutMs, streamOptions);
      }
      // A stream that fits in one body is short; a larger upload binds a session of its own, so uploads run in parallel.
    }, (result) => result.reusable, short).catch((error: unknown) => {
      // The refused copy goes again once, as it is, on a session of its own: it never asks for zstd again.
      if (error instanceof RetryPlainCopy && options.copyZstd) {
        return this.sessionFrames(id, target, body, input, { ...options, copyZstd: undefined });
      }
      throw error;
    });
  }

  /**
   * Deletes, best effort, what the site placed under a request label after a create or fork failed with `after`. A
   * failure that placed nothing (placedNothing) needs no sweep. After a failure with no answer, the site can commit
   * just after the connection broke: so a sweep that found nothing looks once more, SWEEP_AGAIN_MS later.
   */
  private async reconcileAllocation(label: string, after?: unknown): Promise<void> {
    if (after !== undefined && placedNothing(after)) return;
    if (await this.sweepLabel(label) > 0 || this.#closed || after === undefined || !noAnswer(after)) return;
    await this.pauseUnlessClosed(SWEEP_AGAIN_MS);
    if (!this.#closed) await this.sweepLabel(label);
  }

  /** One sweep of a label: at most MAX_LABEL_SWEEPS of a client at a time. Answers how many sandboxes it found. */
  private async sweepLabel(label: string): Promise<number> {
    if (this.#labelSweeps >= MAX_LABEL_SWEEPS) await new Promise<void>((go) => this.#sweepsWaiting.push(go));
    else this.#labelSweeps += 1;
    try {
      const found = await this.requestSite('GET', `/api/v1/sandboxes?label=${REQUEST_LABEL_KEY}=${label}`);
      const sandboxes = Array.isArray(found.sandboxes) ? found.sandboxes : [];
      let count = 0;
      for (const item of sandboxes) {
        if (!item || typeof item !== 'object') continue;
        const labels = (item as Record<string, unknown>).labels;
        if (!labels || typeof labels !== 'object' || (labels as Record<string, unknown>)[REQUEST_LABEL_KEY] !== label) continue;
        const id = (item as Record<string, unknown>).id;
        if (typeof id === 'string' && /^box_[a-z2-7]{16}$/.test(id)) {
          count += 1;
          await this.requestSite('DELETE', `/api/v1/sandboxes/${encodeURIComponent(id)}`).catch(() => undefined);
        }
      }
      return count;
    } catch {
      // The original allocation error remains the useful failure. The sweep is best effort.
      return 0;
    } finally {
      const next = this.#sweepsWaiting.shift();
      if (next) next();
      else this.#labelSweeps -= 1;
    }
  }

  /** Waits `ms`, or less if the client closes. */
  private pauseUnlessClosed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.#closeWaits.delete(end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.#closeWaits.add(end);
    });
  }

  async create(
    options: AmberCreateOptions = {},
    defaultEnvs?: Record<string, string>,
  ): Promise<AmberSandbox> {
    // A host can hold a volume for a moment after its last box was deleted on the site by another caller, and the
    // site can place a volume on a host that cannot take it yet. The Door then refuses the create with
    // `volume_in_use` or `moved`, and the create pass is spent: so each try asks the site again, within the timeout.
    const deadline = Date.now() + (options.readyTimeoutMs ?? this.#config.timeoutMs);
    let inUse = 0;
    let moved = 0;
    for (;;) {
      try {
        return await this.createOnce(options, defaultEnvs);
      } catch (error) {
        const refusal = error && typeof error === 'object' ? HOST_VOLUME_REFUSALS.get(error) : undefined;
        const delayMs = refusal === 'volume_in_use'
          ? VOLUME_IN_USE_RETRY_MS[inUse++]
          : refusal === 'moved'
            ? VOLUME_MOVED_RETRY_MS[Math.min(moved++, VOLUME_MOVED_RETRY_MS.length - 1)]
            : undefined;
        // `!(... < deadline)` also stops at once when the timeout is not a number.
        if (delayMs === undefined || !(Date.now() + delayMs < deadline)) throw error;
        await sleep(delayMs);
      }
    }
  }

  private async createOnce(
    options: AmberCreateOptions,
    defaultEnvs: Record<string, string> | undefined,
  ): Promise<AmberSandbox> {
    const size = options.size ?? this.#config.size ?? 'mu';
    if (!['mu', 's', 'm', 'l'].includes(size)) throw safeError('Amber size must be mu, s, m, or l');
    const template = options.template === undefined ? undefined : validateAmberTemplate(options.template);
    const requested = normalizeAmberUser(options.user);
    // Root provisions no user of its own: the box gets its person as it would otherwise, and its commands run as root.
    const runAsRoot = requested === 'root' || (requested === undefined && this.#defaultCommand.root);
    const user = runAsRoot
      ? undefined
      : requested ?? (options.person === undefined ? this.#config.user : undefined);
    const rawPerson = user
      ? { name: user, home: `/home/${user}` }
      : options.person !== undefined ? options.person : this.#config.person;
    const person = resolveOptionalPerson(rawPerson);
    const requestLabel = randomBytes(12).toString('hex');
    const labels = { ...options.labels, [REQUEST_LABEL_KEY]: requestLabel };
    const name = options.name ?? `csdk-${requestLabel.slice(0, 16)}`;
    const ttlSeconds = options.ttlSeconds === undefined ? this.#config.ttlSeconds : options.ttlSeconds;
    if (ttlSeconds !== null && (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 604_800)) {
      throw safeError('Amber ttlSeconds must be null or an integer from 1 through 604800');
    }
    const siteBody: Record<string, unknown> = { size, name, labels, ttl_seconds: ttlSeconds };
    const volumes = options.volumes === undefined || options.volumes.length === 0 ? undefined : siteVolumes(options.volumes);
    if (volumes) siteBody.volumes = volumes;
    if (template !== undefined) siteBody.template = template;
    let placed: Record<string, unknown>;
    try {
      placed = await this.placeCreate(siteBody);
    } catch (error) {
      // The site refuses a volume that a live sandbox holds, and waiting does not free it (VOL-15): so the
      // provider's settle loop stops at once.
      if (error && typeof error === 'object' && (error as { code?: string }).code === 'volume_in_use') {
        (error as { volumeHeld?: boolean }).volumeHeld = true;
      }
      await this.reconcileAllocation(requestLabel, error);
      throw error;
    }
    let id: string | undefined;
    try {
      const siteBox = boxData(placed.sandbox);
      id = siteBox.id;
      const epoch = this.epochOf(id);
      const { placement, seed } = this.cacheCreateSession(placed, id);
      const createPass = placed.create_pass;
      if (typeof createPass !== 'string' || !createPass) throw safeError('Amber site returned no create pass');
      // The host keeps its box-<size> default: a Level 0 host takes the template from the signed pass, and an older
      // host reads it from the body, as it did before templates could be named.
      const hostBody: Record<string, unknown> = {
        name,
        labels,
        template: template ?? `box-${size}`,
      };
      const network = options.network ?? this.#config.network;
      if (network === 'public' || network === 'none') hostBody.network = network;
      if (options.readyTimeoutMs !== undefined) hostBody.ready_timeout_ms = options.readyTimeoutMs;
      if (ttlSeconds !== null) hostBody.ttl_seconds = ttlSeconds;
      if (person) hostBody.person = { name: person.name, home: person.home };
      if (volumes) hostBody.volumes = hostVolumes(placed.volume_binds, volumes.length);
      const { reply, sessionParked } = await this.hostPassRequest(
        placement,
        createPass,
        'POST',
        '/v1/boxes',
        hostBody,
        requestLabel,
        true,
        { bindSession: { id, epoch, seed } },
      );
      const data = hostData(reply, id);
      data.size ??= size;
      data.name ??= siteBox.name ?? name;
      data.expires_at ??= siteBox.expires_at;
      // Every Amber Level 0 Door enforces strict `CreateBox` schema validation (`additionalProperties: false` /
      // `#[serde(deny_unknown_fields)]`) and synchronously provisions `person.home` inside the microVM before
      // returning `201 Created` (failing closed with 4xx/5xx otherwise), while `Box` replies intentionally omit
      // `person` metadata. An explicit `data.home` / `data.person.home` overrides if ever returned.
      const homeDir = person
        ? (extractBoxPersonHome(data) ?? extractBoxPersonHome(siteBox) ?? person.home)
        : DEFAULT_AGENT_HOME;
      this.rememberBoxCommand(id, runAsRoot, homeDir);
      this.rememberForkBatch(id, data, placement);
      this.noteCopyZstd(placement, data);
      if (volumes || dataHoldsVolume(data)) this.rememberBoxVolume(id);
      if (!sessionParked) this.schedulePrewarm(id, 1);
      return new AmberSandbox(this, data, defaultEnvs, homeDir);
    } catch (error) {
      if (id) {
        const code = error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
        if (volumes && (code === 'volume_in_use' || code === 'moved')) HOST_VOLUME_REFUSALS.set(error as object, code);
        this.#boxHomes.delete(id);
        this.#boxCommand.delete(id);
        this.#boxVolumes.delete(id);
        this.#boxForkBatch.delete(id);
        this.evictSandbox(id);
        await this.requestSite('DELETE', `/api/v1/sandboxes/${encodeURIComponent(id)}`).catch(() => undefined);
      } else {
        await this.reconcileAllocation(requestLabel, error);
      }
      throw error;
    }
  }

  /**
   * The site's placement of one create, as `POST /api/v1/sandboxes`. A body that cannot be sent fails here, marked as
   * never sent, so that no sweep looks for its label. The creates that start in one turn go from a microtask, with no
   * timer: one alone as before, and two or more as `POST /api/v1/sandboxes/batch` calls (flushCreateTurn).
   */
  private placeCreate(siteBody: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.#closed) return Promise.reject(unsentError(CLIENT_CLOSED));
    try {
      JSON.stringify(siteBody);
    } catch (error) {
      if (error && typeof error === 'object') UNSENT.add(error);
      return Promise.reject(error);
    }
    if (this.#dependencies.siteRequest || !this.#siteTakesCreateBatch) {
      return this.requestSite('POST', '/api/v1/sandboxes', siteBody, undefined, this.#config.timeoutMs, false, true);
    }
    return new Promise((done, failed) => {
      let turn = this.#createTurn;
      if (!turn) {
        const started: CreateItem[] = [];
        this.#createTurn = turn = started;
        queueMicrotask(() => this.flushCreateTurn(started));
      }
      turn.push({ body: siteBody, done, failed });
    });
  }

  /**
   * Sends the creates of a turn in calls of about equal size, at most CREATE_BATCH_MOST each, all within one deadline
   * from the flush. A create alone goes alone, and so does each create to a site that speaks HTTP/1.1, as before: only
   * an h2 site gets batches. A dial that fails fails each create, as never sent, with no second dial for each.
   */
  private flushCreateTurn(turn: CreateItem[]): void {
    if (this.#createTurn === turn) this.#createTurn = undefined;
    if (!turn.length) return;
    if (this.#closed) {
      for (const item of turn) item.failed(unsentError(CLIENT_CLOSED));
      return;
    }
    if (turn.length === 1) {
      this.placeCreateAlone(turn[0]!);
      return;
    }
    const deadline = Date.now() + this.#config.timeoutMs;
    void this.siteSpeaksH2(deadline).then((h2) => {
      if (this.#closed) {
        for (const item of turn) item.failed(unsentError(CLIENT_CLOSED));
        return;
      }
      if (typeof h2 !== 'boolean') {
        for (const item of turn) item.failed(copySiteError(h2.error));
        return;
      }
      if (!h2) {
        for (const item of turn) this.placeCreateAlone(item, deadline);
        return;
      }
      const calls = Math.ceil(turn.length / CREATE_BATCH_MOST);
      for (let call = 0, at = 0; call < calls; call += 1) {
        const chunk = turn.slice(at, at += Math.ceil((turn.length - at) / (calls - call)));
        if (chunk.length === 1) this.placeCreateAlone(chunk[0]!, deadline);
        else void this.placeCreateBatch(chunk, deadline);
      }
    });
  }

  /**
   * Whether the site speaks h2: known from a connection it holds, or from the origin's one dial, which the calls would
   * wait for anyway. A dial that fails gives its error, marked as never sent.
   */
  private async siteSpeaksH2(deadline: number): Promise<boolean | { error: unknown }> {
    try {
      const url = new URL(this.#config.siteUrl);
      const origin = siteOrigin(url);
      if (origin.http1) return false;
      if (origin.sessions.some((entry) => !entry.done)) return true;
      const left = deadline - Date.now();
      await siteWait(dialSite(url, origin, left).promise, this.#closeController.signal, left);
      return !origin.http1;
    } catch (error) {
      if (error && typeof error === 'object') UNSENT.add(error);
      return { error };
    }
  }

  private placeCreateAlone(item: CreateItem, deadline?: number): void {
    if (this.#closed) {
      item.failed(unsentError(CLIENT_CLOSED));
      return;
    }
    const timeoutMs = deadline === undefined ? this.#config.timeoutMs : deadline - Date.now();
    this.requestSite('POST', '/api/v1/sandboxes', item.body, undefined, timeoutMs, false, true)
      .then(item.done, item.failed);
  }

  /**
   * One batch call for the creates of `chunk`. Each create gets its own result, as a create alone would, and fails or
   * goes on alone: its label is its own, so a failure looks only for its own sandbox. A batch that the site refused
   * unread sends its creates alone, and a site without the route gets each later create alone. Any other failure of
   * the call, with or without a status, fails each create with it, as it would have failed alone. A batch goes only
   * on an h2 connection: a site found speaking HTTP/1.1 gets its creates alone.
   */
  private async placeCreateBatch(chunk: CreateItem[], deadline: number): Promise<void> {
    if (this.#closed) {
      for (const item of chunk) item.failed(unsentError(CLIENT_CLOSED));
      return;
    }
    let answer: Record<string, unknown>;
    try {
      answer = await this.requestSite(
        'POST',
        CREATE_BATCH_PATH,
        { creates: chunk.map((item) => item.body) },
        undefined,
        deadline - Date.now(),
        true,
        true,
      );
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 404 || status === 405) this.#siteTakesCreateBatch = false;
      const unread = (typeof status === 'number' && BATCH_REFUSED_UNREAD.has(status))
        || (error !== null && typeof error === 'object' && SITE_NEEDS_H2.has(error));
      if (unread && this.#closed) {
        for (const item of chunk) item.failed(unsentError(CLIENT_CLOSED));
      } else if (unread) {
        for (const item of chunk) this.placeCreateAlone(item, deadline);
      } else {
        for (const item of chunk) item.failed(copySiteError(error));
      }
      return;
    }
    const results = answer.results;
    if (!Array.isArray(results) || results.length !== chunk.length) {
      // The site may have placed some of them: each create looks for its own sandbox.
      for (const item of chunk) item.failed(safeError('Amber site did not answer each create of its batch once'));
      return;
    }
    const outcomes = batchOutcomes(chunk, results);
    if (!outcomes) {
      for (const item of chunk) item.failed(safeError('Amber site returned an inconsistent create batch'));
      return;
    }
    chunk.forEach((item, index) => {
      const result = outcomes[index]!;
      if ('error' in result) item.failed(result.error);
      else item.done(result.value);
    });
  }

  async fork(
    parentId: string,
    options: AmberForkOptions = {},
    defaultEnvs?: Record<string, string>,
  ): Promise<AmberSandbox> {
    boxId(parentId);
    if ((options as { network?: unknown }).network !== undefined) {
      throw safeError('Amber forks keep their parent\'s network mode, so fork() does not take a network option');
    }
    if ((options as { person?: unknown }).person !== undefined) {
      throw safeError('Amber forks keep their parent\'s user and home directory, so fork() does not take a person option');
    }
    if ((options as { template?: unknown }).template !== undefined) {
      throw safeError('Amber forks keep their parent\'s disk image, so fork() does not take a template option');
    }
    const user = (options as { user?: unknown }).user;
    if (user !== undefined && user !== 'root') {
      throw safeError('Amber forks keep their parent\'s user, so fork() takes only user "root", to run commands as root');
    }
    const readyTimeoutMs = options.readyTimeoutMs as unknown;
    if (
      readyTimeoutMs !== undefined
      && !(Number.isInteger(readyTimeoutMs) && (readyTimeoutMs as number) >= 1 && (readyTimeoutMs as number) <= MAX_READY_TIMEOUT_MS)
    ) {
      throw safeError(`Amber readyTimeoutMs must be an integer from 1 through ${MAX_READY_TIMEOUT_MS}`);
    }
    // Checked before the fork joins its parent's wave, which a throw after that would leave waiting for it.
    const ttlSeconds = options.ttlSeconds as unknown;
    if (ttlSeconds !== undefined && ttlSeconds !== null
      && (!Number.isInteger(ttlSeconds) || (ttlSeconds as number) < 1 || (ttlSeconds as number) > 604_800)) {
      throw safeError('Amber ttlSeconds must be null or an integer from 1 through 604800');
    }
    const forkLabels = options.labels as unknown;
    if (forkLabels !== undefined && (!forkLabels || typeof forkLabels !== 'object' || Array.isArray(forkLabels))) {
      throw safeError('Amber labels must be an object');
    }
    const runAsRoot = user === 'root' || (this.#boxCommand.get(parentId)?.root ?? this.#defaultCommand.root);
    const parentHome = this.knownHome(parentId);
    const requestLabel = randomBytes(12).toString('hex');
    const labels = { ...options.labels, [REQUEST_LABEL_KEY]: requestLabel };
    const siteBody: Record<string, unknown> = {};
    if (options.size) siteBody.size = options.size;
    if (options.name) siteBody.name = options.name;
    siteBody.labels = labels;
    if (options.ttlSeconds !== undefined) siteBody.ttl_seconds = options.ttlSeconds;
    // Sent only when asked: a host from before volumes refuses a field it does not know.
    if (options.detachVolumes === true) siteBody.detach_volumes = true;
    // Forks of one parent that start together go to its host in one call, which pauses the parent once for all of
    // them. A batch takes only labels and a ready timeout of 60 s at most, so a fork with more goes alone. So does a
    // fork of a parent whose host this client has not seen say that it takes batches.
    const batchable = options.name === undefined
      && options.detachVolumes !== true
      && (options.readyTimeoutMs === undefined || options.readyTimeoutMs <= MAX_BATCH_READY_TIMEOUT_MS)
      && this.#boxForkBatch.has(parentId);
    const wave = batchable ? this.joinForkWave(parentId) : undefined;
    let inWave = wave !== undefined;
    const leaveWave = () => {
      if (!inWave) return;
      inWave = false;
      wave!.atSite -= 1;
      this.flushForkWave(parentId, wave!, false);
    };
    // Batchable forks with no labels of their caller, such as restores of a snapshot, that start in one turn with the
    // same options ask the site in one counted call, so that their passes come back together.
    const counted = batchable && this.#siteTakesForkCount && (options.labels === undefined || Object.keys(options.labels).length === 0);
    let placed: Record<string, unknown>;
    try {
      placed = counted
        ? await this.reserveFork(parentId, siteBody, requestLabel, user === 'root', leaveWave)
        : await this.requestSite('POST', `/api/v1/sandboxes/${encodeURIComponent(parentId)}/fork`, siteBody);
    } catch (error) {
      leaveWave();
      // A counted fork's call already looked for what the site placed under the label that it sent.
      if (!counted) await this.reconcileAllocation(requestLabel, error);
      throw error;
    }
    let id: string | undefined;
    try {
      const siteBox = boxData(placed.sandbox);
      id = siteBox.id;
      const epoch = this.epochOf(id);
      const { placement, seed } = this.cacheCreateSession(placed, id);
      const forkPass = placed.fork_pass;
      if (typeof forkPass !== 'string' || !forkPass) throw safeError('Amber site returned no fork pass');
      const hostBody: Record<string, unknown> = {};
      if (options.name) hostBody.name = options.name;
      if (siteBox.labels) hostBody.labels = siteBox.labels;
      if (options.readyTimeoutMs !== undefined) hostBody.ready_timeout_ms = options.readyTimeoutMs;
      if (options.detachVolumes === true) hostBody.detach_volumes = true;
      const shouldPrewarm = options.prewarm ?? (options.ttlSeconds !== null);
      const childId = id;
      // The parent moved to a machine whose host has not said that it takes batches: this fork goes alone.
      if (placement.mid !== this.#boxForkBatch.get(parentId)) leaveWave();
      const alone = () => this.hostPassRequest(
        placement,
        forkPass,
        'POST',
        `/v1/boxes/${encodeURIComponent(parentId)}/fork`,
        hostBody,
        requestLabel,
        shouldPrewarm,
        shouldPrewarm ? { bindSession: { id: childId, epoch, seed } } : {},
      );
      const { reply, sessionParked } = inWave
        ? await new Promise<HostPassReply>((done, failed) => {
          inWave = false;
          const batchOptions: Record<string, unknown> = {};
          if (siteBox.labels) batchOptions.labels = siteBox.labels;
          if (options.readyTimeoutMs !== undefined) batchOptions.ready_timeout_ms = options.readyTimeoutMs;
          wave!.ready.push({ id: childId, placement, forkPass, options: batchOptions, alone, done, failed });
          wave!.atSite -= 1;
          this.flushForkWave(parentId, wave!, false);
        })
        : await alone();
      const data = hostData(reply, id);
      if (siteBox.name !== undefined || options.name !== undefined) {
        data.name ??= siteBox.name ?? options.name;
      }
      data.expires_at ??= siteBox.expires_at;
      const inheritedHome = extractBoxPersonHome(data) ?? extractBoxPersonHome(siteBox) ?? this.knownHome(parentId) ?? parentHome;
      this.rememberBoxCommand(id, runAsRoot, inheritedHome);
      this.rememberForkBatch(id, data, placement);
      this.noteCopyZstd(placement, data);
      if (shouldPrewarm && !sessionParked) this.schedulePrewarm(id, 1);
      return new AmberSandbox(this, data, defaultEnvs, inheritedHome ?? null);
    } catch (error) {
      leaveWave();
      if (id) {
        this.#boxHomes.delete(id);
        this.#boxCommand.delete(id);
        this.#boxForkBatch.delete(id);
        this.evictSandbox(id);
        await this.requestSite('DELETE', `/api/v1/sandboxes/${encodeURIComponent(id)}`).catch(() => undefined);
      } else {
        await this.reconcileAllocation(requestLabel, error);
      }
      throw error;
    }
  }

  /**
   * The site's placement of a fork that can share a counted call: the forks of one parent that start in one turn with
   * the same size, lease and user go to the site as one `POST /api/v1/sandboxes/{parent}/fork` with `count`, sent from
   * a microtask, with no timer. A fork alone goes with its own body, as before.
   */
  private reserveFork(
    parentId: string,
    body: Record<string, unknown>,
    requestLabel: string,
    root: boolean,
    leave: () => void,
  ): Promise<Record<string, unknown>> {
    const key = JSON.stringify([parentId, body.size ?? null, body.ttl_seconds === undefined ? 'inherit' : body.ttl_seconds, root]);
    return new Promise((done, failed) => {
      let group = this.#forkReserves.get(key);
      if (!group) {
        const started: ForkReserve[] = [];
        this.#forkReserves.set(key, group = started);
        queueMicrotask(() => this.flushForkReserves(parentId, key, started));
      }
      group.push({ body, requestLabel, done, failed, leave });
    });
  }

  /** Sends the counted calls of a turn, of at most MAX_FORK_BATCH forks each. Each fork's promise settles. */
  private flushForkReserves(parentId: string, key: string, group: ForkReserve[]): void {
    if (this.#forkReserves.get(key) === group) this.#forkReserves.delete(key);
    const items = group.splice(0);
    for (let i = 0; i < items.length; i += MAX_FORK_BATCH) {
      const chunk = items.slice(i, i + MAX_FORK_BATCH);
      void this.reserveForkChunk(parentId, chunk).catch((error: unknown) => {
        for (const item of chunk) item.failed(error);
      });
    }
  }

  /**
   * One counted site call for the forks of `chunk`, under one request label of its own. The site places all of them
   * or none, and answers `{ forks }`, each entry as a fork alone gets it. Each fork then goes on as a fork alone, from
   * its own entry: it calls the host, and on a failure deletes its own sandbox and no other.
   *
   * When the site refused the call before it placed any fork (`countRefusedBeforePlacing`), each fork asks alone, so
   * that the forks that fit are still made. Any other failure, or no answer, can come after the site placed them, so
   * none is sent again: the client looks once for what the site placed under the call's label, deletes it, and each
   * fork fails. So does an answer that does not list each fork once, with its pass and the call's label. A site from
   * before `count` answers with one whole fork (verifiedSingleFork): the first fork takes it, and the others ask alone,
   * then and from then on.
   */
  private async reserveForkChunk(parentId: string, chunk: ForkReserve[]): Promise<void> {
    const target = `/api/v1/sandboxes/${encodeURIComponent(parentId)}/fork`;
    const alone = async (item: ForkReserve) => {
      try {
        item.done(await this.requestSite('POST', target, item.body));
      } catch (error) {
        item.leave();
        await this.reconcileAllocation(item.requestLabel, error);
        item.failed(error);
      }
    };
    if (this.#closed) {
      for (const item of chunk) item.failed(unsentError(FORK_CLOSED));
      return;
    }
    if (chunk.length === 1 || !this.#siteTakesForkCount) {
      await Promise.all(chunk.map(alone));
      return;
    }
    const groupLabel = randomBytes(12).toString('hex');
    // The forks of a chunk share their body but for their own labels, which hold only their request label.
    const body = { ...chunk[0].body, labels: { [REQUEST_LABEL_KEY]: groupLabel }, count: chunk.length };
    let placed: Record<string, unknown>;
    try {
      placed = await this.requestSite('POST', target, body);
    } catch (error) {
      if (!countRefusedBeforePlacing(error)) {
        for (const item of chunk) item.leave();
        await this.reconcileAllocation(groupLabel, error);
        for (const item of chunk) item.failed(error);
      } else if (this.#closed) {
        for (const item of chunk) item.failed(unsentError(FORK_CLOSED));
      } else {
        await Promise.all(chunk.map(alone));
      }
      return;
    }
    const forks = placed.forks;
    const single = forks === undefined ? this.verifiedSingleFork(parentId, placed, groupLabel) : undefined;
    if (single !== undefined) {
      // A site from before `count` made one fork and passed over the count. The first fork takes it, and the others
      // ask alone, then and from then on.
      this.#siteTakesForkCount = false;
      if (this.#closed) {
        await this.requestSite('DELETE', `/api/v1/sandboxes/${encodeURIComponent(single)}`).catch(() => undefined);
        for (const item of chunk) item.failed(unsentError(FORK_CLOSED));
        return;
      }
      chunk[0]!.done(placed);
      await Promise.all(chunk.slice(1).map(alone));
      return;
    }
    const ids = new Set<string>();
    // Each entry names its sandbox as fork() reads it (boxData), so a fork that fails after this deletes its own.
    const whole = Array.isArray(forks) && forks.length === chunk.length && forks.every((entry) => {
      const fork = entry as { sandbox?: unknown; fork_pass?: unknown; placement_token?: unknown } | null;
      let box: AmberBoxData;
      try {
        box = boxData(fork?.sandbox);
      } catch {
        return false;
      }
      // An answer that names the parent must never lead a failed fork to delete the parent.
      if (box.id === parentId || ids.has(box.id)) return false;
      ids.add(box.id);
      return (box.labels as Record<string, unknown> | undefined)?.[REQUEST_LABEL_KEY] === groupLabel
        && typeof fork!.fork_pass === 'string' && fork!.fork_pass !== ''
        && typeof fork!.placement_token === 'string';
    });
    if (!whole) {
      for (const item of chunk) item.leave();
      await this.reconcileAllocation(groupLabel);
      const error = safeError('Amber site did not answer each fork of its counted call once', 502, 'bad_reply');
      for (const item of chunk) item.failed(error);
      return;
    }
    chunk.forEach((item, i) => item.done((forks as Array<Record<string, unknown>>)[i]!));
  }

  /**
   * The sandbox ID of an answer to a counted call that is one whole fork of `parentId` under `groupLabel`, with its
   * pass and a placement token that verifies: the answer of a site from before `count`. Else undefined.
   */
  private verifiedSingleFork(parentId: string, placed: Record<string, unknown>, groupLabel: string): string | undefined {
    try {
      const box = boxData(placed.sandbox);
      if (box.id === parentId || (box.labels as Record<string, unknown> | undefined)?.[REQUEST_LABEL_KEY] !== groupLabel) return undefined;
      if (typeof placed.fork_pass !== 'string' || !placed.fork_pass || typeof placed.placement_token !== 'string') return undefined;
      verifyPlacementToken(placed.placement_token, box.id, this.#config.passPubkeys);
      return box.id;
    } catch {
      return undefined;
    }
  }

  private joinForkWave(parentId: string): ForkWave {
    let wave = this.#forkWaves.get(parentId);
    if (!wave) this.#forkWaves.set(parentId, wave = { atSite: 0, ready: [] });
    wave.atSite += 1;
    return wave;
  }

  /**
   * Sends the ready forks of a wave to the host once no fork of the wave waits for the site, once they fill a batch,
   * or once the first of them waited FORK_WAVE_WAIT_MS. Otherwise it starts that wait.
   */
  private flushForkWave(parentId: string, wave: ForkWave, waited: boolean): void {
    if (!wave.atSite && this.#forkWaves.get(parentId) === wave) this.#forkWaves.delete(parentId);
    if (!wave.ready.length) return;
    if (this.#closed) {
      this.failForkWave(wave);
      return;
    }
    if (waited || !wave.atSite || wave.ready.length >= MAX_FORK_BATCH) {
      clearTimeout(wave.timer);
      wave.timer = undefined;
      void this.forkOnHost(parentId, wave.ready.splice(0));
      return;
    }
    wave.timer ??= setTimeout(() => this.flushForkWave(parentId, wave, true), FORK_WAVE_WAIT_MS);
  }

  /** Stops a wave's wait, and fails its ready forks: their callers delete them on the site. */
  private failForkWave(wave: ForkWave): void {
    clearTimeout(wave.timer);
    wave.timer = undefined;
    for (const job of wave.ready.splice(0)) job.failed(safeError('Amber client closed before the fork reached its host'));
  }

  /**
   * Sends ready forks to the host (`forkBatchChunks`). Each fork's promise settles whatever is thrown: a throw before
   * any call fails every fork, and a throw in one call fails the forks of that call that are not settled yet.
   */
  private async forkOnHost(parentId: string, jobs: ForkJob[]): Promise<void> {
    let chunks: ForkJob[][];
    try {
      chunks = forkBatchChunks(jobs);
    } catch (error) {
      for (const job of jobs) job.failed(error);
      return;
    }
    await Promise.all(chunks.map((chunk) => this.forkBatchOnHost(parentId, chunk).catch((error: unknown) => {
      for (const job of chunk) job.failed(error);
    })));
  }

  /**
   * One `POST /v1/boxes/{parent}/fork-batch`, authorized by the first fork's pass, with each fork's pass in the body.
   * The host spends the passes together, pauses the parent once, and answers `{ data: { forks } }`, one entry for each
   * fork, by its ID. A fork that the host refused fails alone, and its caller deletes it on the site. An answer that
   * does not name a fork exactly once, with that fork's own box, fails that fork.
   *
   * Each fork goes alone with its own pass only when the whole call was refused before any pass was spent
   * (`forkBatchRefusedBeforeSpend`), and the client is still open. Any other refusal, a 503 without `started: false`
   * included, or no answer, can come after the passes were spent: sending them again would only be refused. So each
   * fork fails, and its caller deletes it on the site. A 404 or 405 also says that the host does not take batches,
   * so the next forks of the parent go alone.
   */
  private async forkBatchOnHost(parentId: string, jobs: ForkJob[]): Promise<void> {
    const alone = (job: ForkJob) => job.alone().then(job.done, job.failed);
    if (jobs.length === 1) return alone(jobs[0]);
    let reply: HttpReply;
    try {
      ({ reply } = await this.hostPassRequest(
        jobs[0].placement,
        jobs[0].forkPass,
        'POST',
        `/v1/boxes/${encodeURIComponent(parentId)}/fork-batch`,
        { forks: jobs.map(forkBatchEntry) },
      ));
    } catch (error) {
      for (const job of jobs) job.failed(error);
      return;
    }
    if (reply.status !== 200) {
      if (reply.status === 404 || reply.status === 405) this.#boxForkBatch.delete(parentId);
      if (!forkBatchRefusedBeforeSpend(reply)) {
        for (const job of jobs) job.failed(doorReplyError(reply));
      } else if (this.#closed) {
        for (const job of jobs) job.failed(safeError('Amber client closed before the fork reached its host'));
      } else {
        await Promise.all(jobs.map(alone));
      }
      return;
    }
    let forks: unknown[];
    try {
      const data = jsonObject(reply.body, 'Amber Door').data as Record<string, unknown> | null | undefined;
      const listed = data && typeof data === 'object' && !Array.isArray(data) ? data.forks : undefined;
      if (!Array.isArray(listed)) throw safeError('Amber Door returned no forks for a fork batch', 502, 'bad_reply');
      forks = listed;
    } catch (error) {
      for (const job of jobs) job.failed(error);
      return;
    }
    for (const job of jobs) {
      const named = forks.filter((child) => (child as { id?: unknown } | null)?.id === job.id);
      const child = named.length === 1 ? named[0] as Record<string, unknown> : undefined;
      const status = typeof child?.status === 'number' ? child.status : 0;
      const data = child?.data;
      const childReply = (code: number, body: unknown): HttpReply => ({
        httpVersion: reply.httpVersion,
        status: code,
        headers: {},
        body: Buffer.from(JSON.stringify(body)),
        earlyBytes: Buffer.alloc(0),
      });
      if (!child || status < 200) {
        job.failed(safeError('Amber Door did not answer this fork exactly once in its fork batch', 502, 'bad_reply'));
      } else if (status < 300) {
        if (data && typeof data === 'object' && !Array.isArray(data) && (data as { id?: unknown }).id === job.id) {
          job.done({ reply: childReply(status, { data }), sessionParked: false });
        } else {
          job.failed(safeError('Amber Door answered a fork in its fork batch with another box', 502, 'bad_reply'));
        }
      } else {
        job.failed(doorReplyError(childReply(Math.max(status, 400), { error: child.error ?? { code: 'internal' } })));
      }
    }
  }

  /** Makes a volume. No machine is involved: the volume is made where a sandbox first mounts it (VOL-2). */
  async createVolume(options: AmberCreateVolumeOptions): Promise<AmberVolumeData> {
    const size = options.sizeGib;
    if (!Number.isInteger(size) || size < 1 || size > 64) throw safeError('Amber volume sizeGib must be an integer from 1 through 64');
    const body: Record<string, unknown> = { size_gib: size };
    if (options.name !== undefined) body.name = options.name;
    if (options.labels !== undefined) body.labels = options.labels;
    return volumeData(await this.requestSite('POST', '/api/v1/volumes', body));
  }

  /** The volume, or `null` when the account has no such volume. */
  async getVolume(id: string): Promise<AmberVolumeData | null> {
    try {
      return volumeData(await this.requestSite('GET', `/api/v1/volumes/${encodeURIComponent(volumeId(id))}`));
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }

  async listVolumes(labels: Record<string, string> = {}): Promise<AmberVolumeData[]> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(labels)) query.append('label', `${key}=${value}`);
    const reply = await this.requestSite('GET', query.size ? `/api/v1/volumes?${query}` : '/api/v1/volumes');
    const items = Array.isArray(reply.volumes) ? reply.volumes : [];
    return items.flatMap((item) => {
      try {
        return [volumeData(item)];
      } catch {
        return [];
      }
    });
  }

  /**
   * Deletes a volume that no sandbox holds. One that a sandbox holds is refused with `volume_in_use`, and one that a
   * machine is still making or giving back with `busy`.
   */
  async deleteVolume(id: string): Promise<AmberVolumeData> {
    const target = `/api/v1/volumes/${encodeURIComponent(volumeId(id))}`;
    try {
      return volumeData(await this.requestSite('DELETE', target));
    } catch (error) {
      // A sandbox holds the volume, and waiting does not free it: the provider's settle loop stops at once. `busy` is
      // left as it is, because a host gives the volume back within moments.
      if (error && typeof error === 'object' && (error as { code?: string }).code === 'volume_in_use') {
        (error as { volumeHeld?: boolean }).volumeHeld = true;
      }
      throw error;
    }
  }

  async list(labels: Record<string, string> = {}): Promise<AmberSandbox[]> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(labels)) query.append('label', `${key}=${value}`);
    const target = query.size ? `/api/v1/sandboxes?${query}` : '/api/v1/sandboxes';
    const reply = await this.requestSite('GET', target);
    const items = Array.isArray(reply.sandboxes) ? reply.sandboxes : [];
    return items.flatMap((item) => {
      try {
        const data = boxData(item);
        const parentHome = typeof data.fork_of === 'string' ? this.knownHome(data.fork_of) : undefined;
        const knownHome = extractBoxPersonHome(data) ?? this.knownHome(data.id) ?? parentHome;
        if (knownHome !== undefined) this.rememberBoxHome(data.id, knownHome);
        if (dataHoldsVolume(data)) this.rememberBoxVolume(data.id);
        return [new AmberSandbox(this, data, {}, knownHome ?? null)];
      } catch {
        return [];
      }
    });
  }

  async get(id: string): Promise<AmberSandbox | null> {
    try {
      const data = await this.boxInfo(id);
      const parentHome = typeof data.fork_of === 'string' ? this.knownHome(data.fork_of) : undefined;
      const knownHome = extractBoxPersonHome(data) ?? this.knownHome(data.id) ?? parentHome;
      if (knownHome !== undefined) this.rememberBoxHome(data.id, knownHome);
      if (dataHoldsVolume(data)) this.rememberBoxVolume(data.id);
      return new AmberSandbox(this, data, {}, knownHome ?? null);
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }

  async boxInfo(id: string): Promise<AmberBoxData> {
    const reply = await this.sessionHttp(id, 'GET', `/v1/boxes/${encodeURIComponent(id)}`);
    return hostData(reply, id);
  }

  async pause(id: string): Promise<AmberBoxData> {
    boxId(id);
    const reply = await this.sessionHttp(id, 'POST', `/v1/boxes/${encodeURIComponent(id)}/pause`, {});
    return hostData(reply, id);
  }

  async resume(id: string): Promise<AmberBoxData> {
    boxId(id);
    const reply = await this.sessionHttp(id, 'POST', `/v1/boxes/${encodeURIComponent(id)}/resume`, {});
    return hostData(reply, id);
  }

  async destroy(id: string): Promise<void> {
    boxId(id);
    // A box that holds a volume gives it back as its VM ends (VOL-22). The site delete is final, and destroy then waits
    // for the host to give the volume back, within min(timeoutMs, 5 s). A host that is slower can still hold it when
    // destroy returns: create and the provider's volume.delete retry that brief lag. The mark stays until the site
    // deletes the box, so a destroy that is tried again after a failed site request still waits.
    const knewVolume = this.#boxVolumes.has(id);
    let deleted: Record<string, unknown> | undefined;
    try {
      deleted = await this.requestSite('DELETE', `/api/v1/sandboxes/${encodeURIComponent(id)}`);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
    this.#knownSnapshots.delete(id);
    this.#boxHomes.delete(id);
    this.#boxCommand.delete(id);
    this.#boxForkBatch.delete(id);
    this.#boxVolumes.delete(id);
    this.evictSandbox(id);
    if (!deleted) return;
    const hadVolume = knewVolume || siteHoldsVolume(deleted.sandbox);
    const token = deleted.placement_token;
    const pass = deleted.delete_pass;
    if (typeof token !== 'string' || typeof pass !== 'string' || !pass || this.#closed) return;
    let placement: PlacementAnswer;
    try {
      placement = verifyPlacementToken(token, id, this.#config.passPubkeys);
    } catch {
      return;
    }
    const cleanupTimeoutMs = Math.min(this.#config.timeoutMs, 5_000);
    const deadlineMs = Date.now() + cleanupTimeoutMs;
    const controller = new AbortController();
    this.#deleteControllers.add(controller);
    // Fleet-manager deletion is authoritative; Door teardown runs asynchronously behind a 2-slot per-Door
    // cap so foreground creates/execs are never starved of unproven Door slots, and parks the unbound Door
    // socket unref'd in `#idleDoors` so sequential creates on the same host reuse it without hanging Node.
    // A box that held a volume waits for it, within the same bound.
    const doorDelete = (async () => {
      const releaseBgSlot = await doorBgDeleteSlots(placement).acquire(cleanupTimeoutMs, controller.signal);
      try {
        const remMs = deadlineMs - Date.now();
        if (remMs <= 0) return;
        await this.hostPassRequest(
          placement,
          pass,
          'DELETE',
          `/v1/boxes/${encodeURIComponent(id)}`,
          undefined,
          undefined,
          true,
          {
            timeoutMs: remMs,
            signal: controller.signal,
            // A delete that destroy waits for keeps Node running until it ends.
            unrefSocket: !hadVolume,
          },
        );
      } finally {
        releaseBgSlot();
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.#deleteControllers.delete(controller);
      });
    if (!hadVolume) return;
    // The wait for a Door slot has an unref'd timer: this one keeps Node running for the same bound.
    const hold = setTimeout(() => undefined, cleanupTimeoutMs);
    try {
      await doorDelete;
    } finally {
      clearTimeout(hold);
    }
  }

  async extendLease(id: string, ttlSeconds: number | null): Promise<void> {
    boxId(id);
    if (ttlSeconds !== null && (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 604_800)) {
      throw safeError('Amber lease must be null or an integer from 1 through 604800');
    }
    await this.requestSite('POST', `/api/v1/sandboxes/${encodeURIComponent(id)}/lease`, { ttl_seconds: ttlSeconds });
  }

  async exec(id: string, command: string, options: AmberExecOptions = {}): Promise<AmberExecResult> {
    if (!command) throw safeError('Amber command must not be empty');
    const body: Record<string, unknown> = { argv: ['sh', '-c', command] };
    if (options.cwd !== undefined) body.cwd = options.cwd;
    if (options.env !== undefined) body.env = options.env;
    // ComputeSDK reads a timeout of 0 or less as none. The agent takes whole milliseconds above 0.
    const commandTimeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Math.max(1, Math.ceil(options.timeoutMs))
      : undefined;
    if (commandTimeoutMs !== undefined) body.timeout_ms = commandTimeoutMs;
    if (options.background) body.detach = true;
    if (options.asRoot ?? this.#boxCommand.get(id)?.root ?? this.#defaultCommand.root) {
      // The host runs only a command that is not detached as root (CRW-54).
      if (options.background) throw safeError('Amber runs a command as root only when it is not in the background');
      body.user = 'root';
      // Root's own home is /root. The copies and relative paths use the box's home, so its commands start there too.
      const home = this.knownHome(id);
      if (options.cwd === undefined && home !== undefined) body.cwd = home;
    }
    const started = Date.now();
    const outDecoder = options.onStdout ? new StringDecoder('utf8') : undefined;
    const errDecoder = options.onStderr ? new StringDecoder('utf8') : undefined;
    const stream = await this.sessionFrames(id, `/v1/boxes/${encodeURIComponent(id)}/exec`, body, undefined, {
      // With no command timeout a long command runs to its end: only a stream that goes silent is given up.
      timeoutMs: commandTimeoutMs === undefined ? null : Math.max(this.#config.timeoutMs, commandTimeoutMs + 10_000),
      stallTimeoutMs: this.#dependencies.stallTimeoutMs ?? STALL_TIMEOUT_MS,
      onStdout: outDecoder ? (chunk) => {
        const text = outDecoder.write(chunk);
        if (text) options.onStdout!(text);
      } : undefined,
      onStderr: errDecoder ? (chunk) => {
        const text = errDecoder.write(chunk);
        if (text) options.onStderr!(text);
      } : undefined,
    });
    const outTail = outDecoder?.end();
    if (outTail) options.onStdout!(outTail);
    const errTail = errDecoder?.end();
    if (errTail) options.onStderr!(errTail);
    const rawExit = stream.end.exit_code;
    const rawSignal = stream.end.signal;
    const exitCode = stream.end.timed_out === true
      ? 124
      : typeof rawExit === 'number'
        ? rawExit
        : typeof rawSignal === 'number'
          ? 128 + rawSignal
          : options.background && typeof stream.end.run === 'string'
            ? 0
            : 125;
    return {
      stdout: stream.stdout.toString('utf8'),
      stderr: stream.stderr.toString('utf8'),
      exitCode,
      durationMs: typeof stream.end.duration_ms === 'number' ? stream.end.duration_ms : Date.now() - started,
      runId: typeof stream.end.run === 'string' ? stream.end.run : undefined,
    };
  }

  async copyIn(
    id: string,
    remotePath: string,
    data: Buffer,
    options?: AmberCopyInOptions,
  ): Promise<void> {
    // Plain input is hashed from the bytes handed to the socket. The packed input hashes each slice as it is packed.
    let hash = createHash('sha256');
    let hashed = 0;
    const sent = (piece: Buffer, from: number) => {
      // A piece at byte 0 starts the input again, on a new attempt: so the digest starts again with it.
      if (from === 0) {
        hash = createHash('sha256');
        hashed = 0;
      }
      hash.update(piece);
      hashed += piece.length;
    };
    const body: Record<string, unknown> = options?.createParents === true
      ? { path: remotePath, create_parents: true }
      : { path: remotePath };
    const stream = await this.sessionFrames(
      id,
      `/v1/boxes/${encodeURIComponent(id)}/copy-in`,
      body,
      data,
      {
        timeoutMs: null,
        stallTimeoutMs: this.#dependencies.stallTimeoutMs ?? STALL_TIMEOUT_MS,
        onInputSent: sent,
        copyZstd: 'in',
      },
    );
    const digest = stream.inputSha256 ?? (hashed === data.length ? hash.digest('hex') : undefined);
    if (digest === undefined || stream.end.size !== data.length || stream.end.sha256 !== digest) {
      throw safeError('Amber copy-in integrity check failed');
    }
  }

  /**
   * Reads a file from the sandbox. A stream that breaks or goes silent is tried again, up to four streams, from
   * where it broke when the sandbox can resume and from byte 0 when it cannot. Each stream is checked against the
   * size and SHA-256 that its End frame reports.
   */
  async copyOut(id: string, remotePath: string): Promise<Buffer> {
    const target = `/v1/boxes/${encodeURIComponent(id)}/copy-out`;
    const delays = this.#dependencies.copyRetryDelaysMs ?? COPY_OUT_BACKOFF_MS;
    let chunks: Buffer[] = [];
    let total = 0;
    let whole = createHash('sha256');
    let resume = true;
    let streams = 0;
    for (;;) {
      if (total && !resume) {
        chunks = [];
        total = 0;
        whole = createHash('sha256');
      }
      const offset = total;
      const part = offset ? createHash('sha256') : undefined;
      let taken = 0;
      const body: Record<string, unknown> = { path: remotePath };
      if (offset) {
        body.offset = offset;
        body.prefix_sha256 = whole.copy().digest('hex');
      }
      streams += 1;
      let end: Record<string, unknown> | undefined;
      let failure: unknown;
      try {
        ({ end } = await this.sessionFrames(id, target, body, undefined, {
          timeoutMs: null,
          stallTimeoutMs: this.#dependencies.stallTimeoutMs ?? STALL_TIMEOUT_MS,
          keepEndError: true,
          discardStdout: true,
          copyZstd: 'out',
          onStdout: (chunk) => {
            chunks.push(chunk);
            whole.update(chunk);
            part?.update(chunk);
            taken += chunk.length;
            total += chunk.length;
          },
        }));
      } catch (error) {
        failure = error;
      }
      let step: CopyOutStep;
      if (end) {
        const endFailure = endFrameError(end);
        if (endFailure) {
          // A file that changed since the first stream is copied again from byte 0. A host that is restarting or
          // cannot reach the sandbox says so in an End frame, and the copy resumes. Any other failure is final.
          const code = (endFailure as { code?: string }).code;
          failure = endFailure;
          if (offset && isPrefixMismatch(end)) step = 'restart';
          else if (code !== undefined && COPY_OUT_RETRY_CODES.has(code)) step = 'retry';
          else throw endFailure;
        } else if (offset && end.offset !== offset) {
          // A sandbox that did not say it resumed at `offset` sent the file from its start: never join the two.
          failure = safeError('Amber copy-out could not resume from where its stream broke');
          step = 'restart_anew';
        } else if (!offset && end.offset !== undefined && end.offset !== 0) {
          // A stream asked from byte 0 that says it began later holds only the end of the file.
          throw safeError('Amber copy-out integrity check failed');
        } else {
          const expectedSha = (part ?? whole).digest('hex');
          if (end.size !== taken || end.sha256 !== expectedSha) {
            throw safeError('Amber copy-out integrity check failed');
          }
          return Buffer.concat(chunks, total);
        }
      } else {
        step = copyOutStep(failure, offset);
      }
      // Every stream counts toward the cap, whether it resumes or starts again.
      if (step === 'raise' || streams >= COPY_OUT_ATTEMPTS) throw failure;
      if (step === 'retry') {
        await sleep(delays[Math.min(streams, delays.length) - 1] ?? 0);
      } else {
        resume = resume && step === 'restart';
        chunks = [];
        total = 0;
        whole = createHash('sha256');
      }
    }
  }
}

export class AmberSandbox {
  readonly id: string;
  #client: AmberClient;
  #data: AmberBoxData;
  #defaultEnvs: Record<string, string>;
  #homeDir: string;
  #homeDirKnown: boolean;
  #homeDirProbe?: Promise<string>;

  constructor(
    client: AmberClient,
    data: AmberBoxData,
    defaultEnvs: Record<string, string> = {},
    homeDir?: string | null,
  ) {
    this.#client = client;
    this.#data = data;
    this.#defaultEnvs = { ...defaultEnvs };
    this.id = data.id;
    const dataHome = extractBoxPersonHome(data);
    if (typeof homeDir === 'string') {
      this.#homeDir = validateAmberHomeDir(homeDir, 'Amber sandbox home');
      this.#homeDirKnown = true;
    } else if (dataHome !== undefined) {
      this.#homeDir = dataHome;
      this.#homeDirKnown = true;
    } else if (homeDir === null) {
      this.#homeDir = DEFAULT_AGENT_HOME;
      this.#homeDirKnown = false;
    } else {
      this.#homeDir = DEFAULT_AGENT_HOME;
      this.#homeDirKnown = true;
    }
  }

  get name(): string | undefined {
    return this.#data.name;
  }

  get homeDir(): string {
    return this.#homeDir;
  }

  get homeDirKnown(): boolean {
    return this.#homeDirKnown;
  }

  get data(): AmberBoxData {
    return { ...this.#data, labels: this.#data.labels ? { ...this.#data.labels } : undefined };
  }

  resolveHomeDir(): Promise<string> {
    if (this.#homeDirKnown) return Promise.resolve(this.#homeDir);
    this.#homeDirProbe ??= (async () => {
      try {
        // The copies run as the box's own user, so its home comes from that user, never from root's /root.
        const result = await this.exec('pwd', { asRoot: false });
        if (result.exitCode !== 0) {
          throw safeError('Amber could not resolve sandbox home directory');
        }
        const raw = result.stdout.replace(/\n$/, '');
        let validated: string;
        try {
          validated = validateAmberHomeDir(raw, 'Amber sandbox home');
        } catch {
          throw safeError('Amber could not resolve sandbox home directory');
        }
        this.#homeDir = validated;
        this.#homeDirKnown = true;
        if (this.#client && typeof this.#client === 'object' && REMEMBER_BOX_HOME in this.#client) {
          this.#client[REMEMBER_BOX_HOME](this.id, this.#homeDir);
        }
        return this.#homeDir;
      } finally {
        this.#homeDirProbe = undefined;
      }
    })();
    return this.#homeDirProbe;
  }

  async refresh(): Promise<AmberBoxData> {
    const fresh = await this.#client.boxInfo(this.id);
    const preservedSize = fresh.size === undefined ? this.#data.size : fresh.size;
    const preservedName = fresh.name === undefined ? this.#data.name : fresh.name;
    this.#data = 'created_at' in fresh
      ? {
        ...fresh,
        ...(preservedSize !== undefined ? { size: preservedSize } : {}),
        ...(preservedName !== undefined ? { name: preservedName } : {}),
      }
      : {
        ...this.#data,
        ...fresh,
        ...(preservedSize !== undefined ? { size: preservedSize } : {}),
        ...(preservedName !== undefined ? { name: preservedName } : {}),
      };
    return this.data;
  }

  async pause(): Promise<AmberBoxData> {
    this.#data = { ...this.#data, ...(await this.#client.pause(this.id)) };
    return this.data;
  }

  async waitUntilPaused(options?: AmberWaitUntilPausedOptions): Promise<AmberBoxData> {
    if (options?.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)) {
      throw safeError('Amber waitUntilPaused timeoutMs must be a non-negative number');
    }
    if (options?.pollIntervalMs !== undefined && (!Number.isFinite(options.pollIntervalMs) || options.pollIntervalMs <= 0)) {
      throw safeError('Amber waitUntilPaused pollIntervalMs must be a positive number');
    }
    if (isPausedBoxState(this.#data.state)) return this.data;
    if (isTerminalUnpausableBoxState(this.#data.state)) {
      throw safeError(`Amber sandbox cannot pause from terminal state "${this.#data.state}"`);
    }
    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_PAUSED_TIMEOUT_MS;
    const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_WAIT_PAUSED_POLL_MS;
    const deadlineMs = Date.now() + timeoutMs;
    for (;;) {
      const refreshed = await this.refresh();
      if (isPausedBoxState(refreshed.state)) return refreshed;
      if (isTerminalUnpausableBoxState(refreshed.state)) {
        throw safeError(`Amber sandbox cannot pause from terminal state "${refreshed.state}"`);
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw safeError('Amber timed out waiting for sandbox to pause');
      }
      await sleep(Math.min(pollIntervalMs, remainingMs));
    }
  }

  async resume(): Promise<AmberBoxData> {
    this.#data = { ...this.#data, ...(await this.#client.resume(this.id)) };
    return this.data;
  }

  exec(command: string, options?: AmberExecOptions): Promise<AmberExecResult> {
    const env = Object.keys(this.#defaultEnvs).length || options?.env
      ? { ...this.#defaultEnvs, ...options?.env }
      : undefined;
    return this.#client.exec(this.id, command, { ...options, env });
  }

  copyIn(path: string, data: Buffer, options?: AmberCopyInOptions): Promise<void> {
    return this.#client.copyIn(this.id, path, data, options);
  }

  copyOut(path: string): Promise<Buffer> {
    return this.#client.copyOut(this.id, path);
  }

  fork(options?: AmberForkOptions): Promise<AmberSandbox> {
    if (this.#homeDirKnown && this.#client && typeof this.#client === 'object' && REMEMBER_BOX_HOME in this.#client) {
      this.#client[REMEMBER_BOX_HOME](this.id, this.#homeDir);
    }
    return this.#client.fork(this.id, options, this.#defaultEnvs);
  }

  extendLease(ttlSeconds: number | null): Promise<void> {
    return this.#client.extendLease(this.id, ttlSeconds);
  }

  destroy(): Promise<void> {
    return this.#client.destroy(this.id);
  }
}

export const amberTestHooks = {
  cborEncode: encodeCbor,
  /** The agent of every site request: a test points it at a local site. */
  siteAgent: SITE_AGENT,
  /** The HTTP/2 site pool: its settings, its connections by origin, and a reset that closes them all. */
  sitePool: {
    settings: SITE_H2,
    state: () => [...SITE_ORIGINS].map(([origin, entry]) => ({
      origin,
      http1: entry.http1,
      dialing: entry.dial !== undefined,
      streams: entry.sessions.map((session) => session.active),
    })),
    reset: () => {
      for (const entry of SITE_ORIGINS.values()) {
        entry.dial?.socket.destroy();
        for (const session of entry.sessions.splice(0)) session.session.destroy();
      }
      SITE_ORIGINS.clear();
    },
  },
  connectPinnedDoor,
  doorSettings,
  normalizeErrorCode,
  resolveAmberConfigWithDoor,
  safeError,
  sanitizeErrorText,
  validateAmberPerson,
  validateAmberTemplate,
  clientState: (client: AmberClient, id?: string) => client[CLIENT_TEST_STATE](id),
  verifyDoorCertificate,
  verifyDoorTrust,
  verifyPlacementToken,
};
