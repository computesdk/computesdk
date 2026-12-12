import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { tangle } from '../index';

it('round-trips large UTF-8 through the public file API, keeping small requests inline and read errors visible', async () => {
  const files = new Map<string, Buffer>();
  const parts = new Map<number, Buffer>();
  const inlineWrites: string[] = [];
  const downloads: string[] = [];
  const ranges: (string | undefined)[] = [];
  let upload = { path: '', sha256: '' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const json = (code: number, data: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/v1/sandboxes/test-files') {
      json(200, { id: 'test-files', name: 'files', status: 'running', filesystemIncarnationId: '00000000-0000-4000-8000-000000000001', filesystemIncarnationProvenance: 'fresh', filesystemIncarnationReadiness: 'ready', createdAt: '2026-12-01T00:00:00Z' });
      return;
    }
    const route = url.pathname.split('/runtime/')[1];
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (route === 'fs/upload-session') {
      upload = JSON.parse(body.toString());
      parts.clear();
      json(200, { data: { uploadId: 'test-upload', partSize: 512 * 1024 } });
    } else if (route?.startsWith('fs/upload-session/test-upload/parts/')) {
      parts.set(Number(route.split('/').pop()), body);
      json(200, {});
    } else if (route === 'fs/upload-session/test-upload/commit') {
      const bytes = Buffer.concat(Array.from({ length: parts.size }, (_, index) => parts.get(index)!));
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (hash !== upload.sha256) { json(400, { error: 'hash mismatch' }); return; }
      files.set(upload.path, bytes);
      json(200, { data: { path: upload.path, size: bytes.length, hash } });
    } else if (route === 'files/write') {
      const { path, content } = JSON.parse(body.toString());
      inlineWrites.push(path);
      if (body.length > 1024 * 1024) { json(413, { error: { code: 'PAYLOAD_TOO_LARGE', message: 'JSON request exceeds limit' } }); return; }
      files.set(path, Buffer.from(content));
      json(200, { success: true, data: { path, size: files.get(path)!.length } });
    } else if (route === 'files/read') {
      const { path } = JSON.parse(body.toString());
      if (path === 'oversize') {
        json(413, { error: { code: 'FILE_TOO_LARGE', message: 'JSON read exceeds limit' } });
        return;
      }
      const bytes = files.get(path);
      if (!bytes) { json(404, { error: { code: 'NOT_FOUND', message: 'missing' } }); return; }
      if (bytes.length > 10 * 1024 * 1024) { json(413, { success: false, error: { code: 'FILE_TOO_LARGE', message: 'JSON read exceeds limit' } }); return; }
      json(200, { success: true, data: { content: bytes.toString('utf8'), encoding: 'utf8' } });
    } else if (route?.startsWith('fs/download/')) {
      const path = decodeURIComponent(route.slice('fs/download/'.length));
      downloads.push(path);
      if (path === 'oversize') {
        // A declared oversized response must fail before the client consumes its body.
        res.writeHead(200, { 'content-length': 256 * 1024 * 1024 + 1 }).end();
        return;
      }
      const bytes = files.get(path)!;
      ranges.push(req.headers.range);
      const part = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (part) {
        const start = Number(part[1]);
        const end = Number(part[2]);
        if (path !== 'no-validator' && req.headers['want-repr-digest'] === 'sha-256=10' && start === 0 && end === 0) {
          res.setHeader('Repr-Digest', `sha-256=:${createHash('sha256').update(bytes).digest('base64')}:`);
        }
        const slice = bytes.subarray(start, end + 1);
        // A writer changed the last byte after the metadata probe.
        const payload = path === 'changed' && end === bytes.length - 1
          ? Buffer.concat([slice.subarray(0, -1), Buffer.from('x')])
          : slice;
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${start}-${end}/${bytes.length}`,
          'content-length': end - start + 1,
        }).end(payload);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length }).end(bytes);
    } else { json(404, { error: 'unexpected route: ' + url.pathname }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const provider = tangle({ apiKey: 'test-only', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const box = await provider.instances.getById('test-files');
    if (!box) throw new Error('missing test instance');
    const large = '\uFEFF' + 'é'.repeat(6 * 1024 * 1024);
    const escaped = '\u0001'.repeat(210_000);
    for (const [path, value] of [['small', 'hello'], ['escaped', escaped], ['large #1', large]]) {
      await box.filesystem.writeFile(path, value);
      expect(await box.filesystem.readFile(path)).toBe(value);
    }
    expect(inlineWrites).toEqual(['small', 'escaped']);
    expect(downloads).toEqual(Array(5).fill('large #1'));
    expect(ranges[0]).toBe('bytes=0-0');
    expect(new Set(ranges).size).toBe(5);
    expect(ranges).not.toContain(undefined);
    await expect(box.filesystem.readFile('absent')).rejects.toMatchObject({ status: 404 });
    expect(downloads).toHaveLength(5);
    files.set('changed', files.get('large #1')!);
    await expect(box.filesystem.readFile('changed')).rejects.toThrow(/SHA-256/);
    files.set('no-validator', files.get('large #1')!);
    expect(await box.filesystem.readFile('no-validator')).toBe(large);
    expect(ranges.slice(-2)).toEqual(['bytes=0-0', undefined]);
    await expect(box.filesystem.readFile('oversize')).rejects.toThrow('exceeds maxBytes');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}, 30_000);
