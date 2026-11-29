import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RegisteredToolRecord } from '@agentapp/shared';
import { redactSecrets } from '../storage/vault.js';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 12_000;

export interface ToolExecutionResult {
  toolName: string;
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  durationMs: number;
}

export function resolveToolCommand(tool: RegisteredToolRecord): {
  command: string;
  baseArgs: string[];
  cwd?: string;
} {
  let command = '';
  const baseArgs: string[] = [];

  if (tool.runner === 'node') {
    command = tool.executablePath.trim() || process.execPath;
    if (!tool.scriptPath.trim()) {
      throw new Error(`Tool "${tool.name}" requires a scriptPath when using runner "node".`);
    }
    const resolvedScript = path.resolve(tool.scriptPath.trim());
    if (!fs.existsSync(resolvedScript)) {
      throw new Error(`Script file not found for tool "${tool.name}": ${resolvedScript}`);
    }
    baseArgs.push(resolvedScript);
  } else if (tool.runner === 'python') {
    command = tool.executablePath.trim() || 'python';
    if (!tool.scriptPath.trim()) {
      throw new Error(`Tool "${tool.name}" requires a scriptPath when using runner "python".`);
    }
    const resolvedScript = path.resolve(tool.scriptPath.trim());
    if (!fs.existsSync(resolvedScript)) {
      throw new Error(`Script file not found for tool "${tool.name}": ${resolvedScript}`);
    }
    baseArgs.push(resolvedScript);
  } else {
    command = tool.executablePath.trim();
    if (!command) {
      throw new Error(`Tool "${tool.name}" requires executablePath when using runner "executable".`);
    }
    if (tool.scriptPath.trim()) {
      baseArgs.push(path.resolve(tool.scriptPath.trim()));
    }
  }

  let cwd: string | undefined;
  if (tool.workingDir.trim()) {
    const resolvedCwd = path.resolve(tool.workingDir.trim());
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new Error(`Working directory not found for tool "${tool.name}": ${resolvedCwd}`);
    }
    cwd = resolvedCwd;
  }

  return { command, baseArgs, cwd };
}

export async function executeRegisteredTool(opts: {
  tool: RegisteredToolRecord;
  callArgs?: string[];
  knownSecrets?: Array<string | undefined | null>;
  signal?: AbortSignal;
}): Promise<ToolExecutionResult> {
  const { tool, callArgs = [], knownSecrets = [], signal } = opts;
  if (!tool.enabled) {
    throw new Error(`Tool "${tool.name}" is currently disabled in Settings -> Tools.`);
  }

  const sanitizedArgs = callArgs
    .slice(0, 24)
    .map((a) => String(a).slice(0, 1000));

  const { command, baseArgs, cwd } = resolveToolCommand(tool);
  const finalArgs = [...baseArgs, ...tool.defaultArgs, ...sanitizedArgs];
  const started = Date.now();

  try {
    const { stdout, stderr } = await execFileAsync(command, finalArgs, {
      cwd,
      timeout: tool.timeoutMs,
      signal,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const cleanOut = redactSecrets(String(stdout ?? ''), knownSecrets).slice(0, MAX_OUTPUT_CHARS);
    const cleanErr = redactSecrets(String(stderr ?? ''), knownSecrets).slice(0, 4000);
    return {
      toolName: tool.name,
      command: path.basename(command),
      args: finalArgs,
      stdout: cleanOut,
      stderr: cleanErr,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stderr =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : '';
    const combined = stderr ? `${msg}\n${stderr}` : msg;
    throw new Error(redactSecrets(combined, knownSecrets).slice(0, 3000));
  }
}
