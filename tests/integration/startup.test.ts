/**
 * @fileoverview Boot the compiled server outside its checkout. Each process owns its
 * environment, including the framework's one-time read of the working directory's .env.
 * @module tests/integration/startup.test
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../fixtures/uls-index.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ENTRY = join(ROOT, 'dist/index.js');
let cwd: string;

beforeAll(() => {
  const sources = readdirSync(join(ROOT, 'src'), { recursive: true, withFileTypes: true });
  const entry = statSync(ENTRY, { throwIfNoEntry: false });
  if (
    !entry ||
    sources.some(
      (file) => file.isFile() && statSync(join(file.parentPath, file.name)).mtimeMs > entry.mtimeMs,
    )
  ) {
    execFileSync('bun', ['run', 'build'], { cwd: ROOT, stdio: 'pipe' });
  }
});

beforeEach(async () => {
  cwd = await makeTempDir('startup');
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function boot(env: Record<string, string> = {}) {
  const input = [
    {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'boot', version: '1' },
      },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list', params: {} },
  ]
    .map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    .join('');
  return spawnSync(process.execPath, [ENTRY], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: process.env.PATH,
      MCP_TRANSPORT_TYPE: 'stdio',
      MCP_LOG_LEVEL: 'error',
      MCP_HTTP_HOST: '127.0.0.1',
      ...env,
    },
  });
}

describe('server startup', () => {
  it.each(['stdio', 'http'])('reports invalid settings before starting %s', (transport) => {
    const run = boot({ MCP_TRANSPORT_TYPE: transport, FCC_SPECTRUM_WIDE_RADIUS: 'maybe' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Configuration error — server failed to start');
    expect(run.stderr).toContain('FCC_SPECTRUM_WIDE_RADIUS');
    expect(run.stderr).not.toContain('McpError:');
    expect(run.stdout).toBe('');
  });

  it('fails through the banner when .env exists but cannot be read', async () => {
    await mkdir(join(cwd, '.env'));
    const run = boot();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Configuration error — server failed to start');
    expect(run.stderr).toContain('Failed to load .env');
  });

  it.each([
    [undefined, 100, false],
    ['true', 230, true],
  ] as const)('reads .env with process override %s', async (override, maximum, redacted) => {
    await writeFile(
      join(cwd, '.env'),
      'FCC_SPECTRUM_WIDE_RADIUS=false\nFCC_SPECTRUM_REDACT_INDIVIDUALS=off\n',
    );
    const run = boot(
      override
        ? { FCC_SPECTRUM_WIDE_RADIUS: override, FCC_SPECTRUM_REDACT_INDIVIDUALS: 'true' }
        : {},
    );
    expect(run.status, run.stderr).toBe(0);
    const messages = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const init = messages.find((m) => m.id === 1).result;
    expect(init.instructions.includes('names are redacted')).toBe(redacted);
    const tools = messages.find((m) => m.id === 2).result.tools;
    const nearby = tools.find(
      (tool: { name: string }) => tool.name === 'fcc_spectrum_find_transmitters',
    );
    expect(nearby.inputSchema.properties.radius_km).toMatchObject({
      maximum,
      description: `Search radius in km (0.1–${maximum}).`,
    });
  });
});
