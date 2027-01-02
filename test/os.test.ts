import { existsSync, type PathLike } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assignmentMessage } from '../src/agent/subagents/worker-history.js';
import type { SubagentRun } from '../src/agent/subagents/types.js';
import { detectSystem, isWindows } from '../src/os/detect.js';
import { renderRequestEnvironmentContext } from '../src/prompts/index.js';
import { resolveShell } from '../src/tools/shell.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const SHELL_CANDIDATES = ['/bin/bash', '/bin/sh', '/bin/zsh', '/opt/shells/fish', '/bin/test-shell'];
const realPlatform = process.platform;

function installShells(...installed: string[]): void {
  vi.mocked(existsSync).mockImplementation((path: PathLike) => {
    const text = String(path);
    return SHELL_CANDIDATES.includes(text) ? installed.includes(text) : actualFs.existsSync(path);
  });
}

function usePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function hackerRun(targetDir: string): SubagentRun {
  return {
    id: 'child-1', parentSessionId: 'parent', title: 'Tester', prompt: 'Test /v1/users', cwd: targetDir,
    provider: 'openai', model: 'test', attempt: 1, status: 'running', createdAt: 1, updatedAt: 1, events: [],
    role: 'hacker_tester', targetDir,
  };
}

function hackerEnvironment(): string {
  const targetDir = actualFs.mkdtempSync(join(tmpdir(), 'clai-os-shell-'));
  try {
    return assignmentMessage({ run: hackerRun(targetDir), signal: new AbortController().signal }, targetDir);
  } finally {
    actualFs.rmSync(targetDir, { recursive: true, force: true });
  }
}

describe('OS detection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(existsSync).mockImplementation(actualFs.existsSync);
    usePlatform(realPlatform);
  });

  it('returns a valid system info object', () => {
    const info = detectSystem();
    expect(info.platform).toBeTruthy();
    expect(info.osName).toBeTruthy();
    expect(info.arch).toBeTruthy();
    expect(info.release).toBeTruthy();
    expect(info.cwd).toBeTruthy();
  });

  it('detects macOS platform correctly', () => {
    const info = detectSystem();
    if (process.platform === 'darwin') {
      expect(info.osName).toBe('macOS');
    }
  });

  it('runs and reports /bin/bash ahead of /bin/sh and $SHELL', () => {
    usePlatform('linux');
    installShells('/bin/bash', '/bin/sh', '/bin/zsh');
    vi.stubEnv('SHELL', '/bin/zsh');
    expect(resolveShell()).toBe('/bin/bash');
    expect(detectSystem().shell).toBe('/bin/bash');
  });

  it('falls back to /bin/sh when /bin/bash is absent', () => {
    usePlatform('linux');
    installShells('/bin/sh', '/bin/zsh');
    vi.stubEnv('SHELL', '/bin/zsh');
    expect(resolveShell()).toBe('/bin/sh');
    expect(detectSystem().shell).toBe('/bin/sh');
  });

  it('uses $SHELL when neither /bin/bash nor /bin/sh exists', () => {
    usePlatform('darwin');
    installShells('/opt/shells/fish', '/bin/zsh');
    vi.stubEnv('SHELL', '/opt/shells/fish');
    expect(resolveShell()).toBe('/opt/shells/fish');
    expect(detectSystem().shell).toBe('/opt/shells/fish');
  });

  it('reports $SHELL from the environment when no shell is found', () => {
    usePlatform('linux');
    installShells();
    vi.stubEnv('SHELL', '/bin/test-shell');
    expect(resolveShell()).toBeUndefined();
    expect(detectSystem().shell).toBe('/bin/test-shell');
  });

  it('reports an unknown shell when none is found and the environment supplies none', () => {
    usePlatform('linux');
    installShells();
    vi.stubEnv('SHELL', undefined);
    vi.stubEnv('ComSpec', undefined);
    expect(detectSystem().shell).toBe('unknown');
  });

  it('reports ComSpec on Windows even when Git Bash sets $SHELL', () => {
    usePlatform('win32');
    vi.stubEnv('SHELL', '/usr/bin/bash');
    vi.stubEnv('ComSpec', 'C:\\Windows\\system32\\cmd.exe');
    expect(resolveShell()).toBe('C:\\Windows\\system32\\cmd.exe');
    expect(detectSystem().shell).toBe('C:\\Windows\\system32\\cmd.exe');
    vi.stubEnv('ComSpec', undefined);
    expect(detectSystem().shell).toBe('cmd.exe');
  });

  it('names the execution shell in the main prompt and the hacker child environment', () => {
    usePlatform('linux');
    vi.stubEnv('SHELL', '/bin/zsh');
    installShells('/bin/bash', '/bin/sh', '/bin/zsh');
    expect(renderRequestEnvironmentContext()).toContain('Shell: /bin/bash\n');
    expect(hackerEnvironment()).toContain('Shell: /bin/bash\n');
    installShells('/bin/sh', '/bin/zsh');
    expect(renderRequestEnvironmentContext()).toContain('Shell: /bin/sh\n');
    expect(hackerEnvironment()).toContain('Shell: /bin/sh\n');
  });

  it('isWindows returns boolean', () => {
    expect(typeof isWindows()).toBe('boolean');
  });
});
