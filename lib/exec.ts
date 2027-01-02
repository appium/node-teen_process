import {spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';

import {quote} from 'shell-quote';

import {CircularBuffer, MAX_BUFFER_SIZE} from './circular-buffer.js';
import {formatEnoent} from './helpers.js';
import type {TeenProcessExecOptions, TeenProcessExecResult, BufferProp, StreamName} from './types.js';

const STDIN_CLOSED_ERRORS = new Set(['EPIPE', 'EOF', 'ECONNRESET', 'ERR_STREAM_DESTROYED']);

/**
 * Spawns a child process and collects its output.
 *
 * This is a promisified version of Node's spawn that collects stdout and stderr,
 * handles timeouts, and provides error context.
 *
 * @template T - The options type extending TeenProcessExecOptions
 * @param cmd - The command to execute
 * @param args - Array of arguments to pass to the command (default: [])
 * @param originalOpts - Execution options including timeout, encoding, environment, etc.
 * @returns Promise resolving to an object with stdout, stderr, and exit code
 *
 * @throws {TypeError} When input is neither a string nor a Buffer, or input is provided without a stdin pipe
 * @throws {ExecError} When the process exits with non-zero code or times out
 *
 * @example
 * ```typescript
 * // Simple execution
 * const {stdout, stderr, code} = await exec('ls', ['-la']);
 *
 * // With timeout and custom encoding
 * const result = await exec('long-running-cmd', [], {
 *   timeout: 5000,
 *   encoding: 'utf8',
 *   cwd: '/custom/path'
 * });
 *
 * // Return output as Buffer
 * const {stdout} = await exec('cat', ['image.png'], {isBuffer: true});
 * ```
 */
export async function exec<T extends TeenProcessExecOptions = TeenProcessExecOptions>(
  cmd: string,
  args: string[] = [],
  originalOpts: T = {} as T,
): Promise<TeenProcessExecResult<BufferProp<T>>> {
  // get a quoted representation of the command for error strings
  const rep = quote([cmd, ...args]);

  const defaults: TeenProcessExecOptions = {
    timeout: undefined,
    encoding: 'utf8',
    killSignal: 'SIGTERM',
    cwd: undefined,
    env: process.env,
    ignoreOutput: false,
    isBuffer: false,
    shell: undefined,
    logger: undefined,
    maxStdoutBufferSize: MAX_BUFFER_SIZE,
    maxStderrBufferSize: MAX_BUFFER_SIZE,
  };

  const opts = applyDefaults(defaults, originalOpts);
  const isBuffer = Boolean(opts.isBuffer);
  const spawnOpts = buildSpawnOptions(opts, originalOpts);

  return await new Promise<TeenProcessExecResult<BufferProp<T>>>((resolve, reject) => {
    const proc = spawn(cmd, args, spawnOpts);
    const stdoutBuffer = new CircularBuffer(opts.maxStdoutBufferSize);
    const stderrBuffer = new CircularBuffer(opts.maxStderrBufferSize);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    const succeed = (result: TeenProcessExecResult<BufferProp<T>>) => {
      clearTimeout(timer);
      resolve(result);
    };
    // Reject immediately so 'close' cannot win while we look up the working directory.
    proc.on('error', fail);
    attachOutput(proc, 'stdout', stdoutBuffer, opts, fail);
    attachOutput(proc, 'stderr', stderrBuffer, opts, fail);

    function getStdio() {
      return {
        stdout: isBuffer ? stdoutBuffer.value() : stdoutBuffer.value().toString(opts.encoding),
        stderr: isBuffer ? stderrBuffer.value() : stderrBuffer.value().toString(opts.encoding),
      };
    }

    timer = startTimeout(proc, opts, () => {
      fail(createExecError(`Command '${rep}' timed out after ${opts.timeout}ms`, getStdio(), null));
    });
    proc.on('close', (code: number | null) => {
      const output = getStdio();
      if (code === 0) {
        succeed({...output, code} as TeenProcessExecResult<BufferProp<T>>);
      } else {
        fail(createExecError(`Command '${rep}' exited with code ${code}`, output, code));
      }
    });

    handleStdin(proc.stdin, opts.input, fail);
  }).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      throw await formatEnoent(err, cmd, opts.cwd?.toString());
    }
    throw err;
  });
}

function applyDefaults<T extends TeenProcessExecOptions>(defaults: TeenProcessExecOptions, originalOpts: T): T {
  const normalizedOriginalOpts = originalOpts !== null && typeof originalOpts === 'object' ? originalOpts : ({} as T);
  const definedOriginalOpts = Object.fromEntries(
    Object.entries(normalizedOriginalOpts).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
  return {...defaults, ...definedOriginalOpts} as T;
}

function attachOutput(
  proc: ChildProcess,
  streamType: StreamName,
  buffer: CircularBuffer,
  opts: TeenProcessExecOptions,
  reject: (error: Error) => void,
) {
  const stream = proc[streamType];
  if (!stream) {
    return;
  }

  stream.on('error', (err: NodeJS.ErrnoException) => {
    const capitalizedStreamType = streamType.charAt(0).toUpperCase() + streamType.slice(1).toLowerCase();
    reject(new Error(`${capitalizedStreamType} '${err.syscall}' error: ${err.stack}`));
  });

  if (opts.ignoreOutput) {
    // https://github.com/nodejs/node/issues/4236
    stream.on('data', () => {});
    return;
  }

  const logDebug = typeof opts.logger?.debug === 'function' ? opts.logger.debug.bind(opts.logger) : null;
  // StringDecoder keeps multi-byte characters split across chunks intact in logs
  const decoder = logDebug ? new StringDecoder(opts.encoding) : null;
  stream.on('data', (chunk: Buffer) => {
    buffer.add(chunk);
    const text = decoder?.write(chunk);
    if (text) {
      logDebug?.(text);
    }
  });
  if (decoder) {
    stream.on('end', () => {
      const rest = decoder.end();
      if (rest) {
        logDebug?.(rest);
      }
    });
  }
}

function createExecError(
  message: string,
  output: {stdout: string | Buffer; stderr: string | Buffer},
  code: number | null,
) {
  return Object.assign(new Error(message), output, {code});
}

function startTimeout(proc: ChildProcess, opts: TeenProcessExecOptions, onTimeout: () => void) {
  if (!opts.timeout) {
    return undefined;
  }
  return setTimeout(() => {
    onTimeout();
    proc.kill(opts.killSignal ?? 'SIGTERM');
  }, opts.timeout);
}

function isStdinClosedError(err: NodeJS.ErrnoException): boolean {
  return err.code !== undefined && STDIN_CLOSED_ERRORS.has(err.code);
}

function handleStdin(
  stdin: ChildProcess['stdin'],
  input: TeenProcessExecOptions['input'],
  reject: (error: Error) => void,
) {
  if (!stdin) {
    return;
  }
  stdin.on('error', (err: NodeJS.ErrnoException) => {
    // A child may close stdin early. Let 'close' report its exit status and stderr.
    if (input !== undefined && isStdinClosedError(err)) {
      return;
    }
    reject(new Error(`Standard input '${err.syscall}' error: ${err.stack}`));
  });
  if (input !== undefined) {
    stdin.end(input);
  }
}

function buildSpawnOptions(opts: TeenProcessExecOptions, originalOpts: TeenProcessExecOptions): SpawnOptions {
  const {input, stdio} = opts;
  const spawnOpts: SpawnOptions = {
    cwd: opts.cwd,
    env: opts.env,
    shell: opts.shell,
    argv0: opts.argv0,
    uid: opts.uid,
    gid: opts.gid,
    detached: opts.detached,
    windowsHide: opts.windowsHide,
    windowsVerbatimArguments: opts.windowsVerbatimArguments,
    signal: opts.signal,
  };
  if (input !== undefined) {
    if (typeof input !== 'string' && !Buffer.isBuffer(input)) {
      throw new TypeError('input must be a string or Buffer');
    }
    const stdin = Array.isArray(stdio) ? stdio[0] : stdio;
    if (stdin != null && stdin !== 'pipe' && stdin !== 'overlapped') {
      throw new TypeError('input requires a pipe for stdin');
    }
    spawnOpts.stdio = stdio ?? 'pipe';
  } else if (Object.prototype.hasOwnProperty.call(originalOpts, 'stdio')) {
    // Preserve the legacy fallback for an explicitly undefined stdio without input.
    spawnOpts.stdio = stdio === undefined ? 'inherit' : stdio;
  }
  return spawnOpts;
}
