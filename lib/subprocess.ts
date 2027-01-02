import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import type {Readable} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';

import {quote} from 'shell-quote';

import {formatEnoent} from './helpers.js';
import type {SubProcessOptions, StartDetector, TIsBufferOpts, StreamName} from './types.js';

type TOutput<T extends SubProcessOptions> = T extends TIsBufferOpts ? Buffer : string;

/**
 * A wrapper around Node's spawn that provides event-driven process management.
 *
 * Extends EventEmitter to provide real-time output streaming and lifecycle events.
 *
 * @template TSubProcessOptions - Options type extending SubProcessOptions
 *
 * @fires SubProcess#output - Emitted when stdout or stderr receives data
 * @fires SubProcess#line-stdout - Emitted for each line of stdout
 * @fires SubProcess#line-stderr - Emitted for each line of stderr
 * @fires SubProcess#lines-stdout - Legacy event emitting stdout lines (deprecated)
 * @fires SubProcess#lines-stderr - Legacy event emitting stderr lines (deprecated)
 * @fires SubProcess#stream-line - Emitted for combined stdout/stderr lines
 * @fires SubProcess#exit - Emitted when process exits
 * @fires SubProcess#stop - Emitted when process is stopped intentionally
 * @fires SubProcess#die - Emitted when process dies unexpectedly with non-zero code
 * @fires SubProcess#end - Emitted when process ends normally with code 0
 *
 * @example
 * ```typescript
 * const proc = new SubProcess('tail', ['-f', 'logfile.txt']);
 *
 * proc.on('output', (stdout, stderr) => {
 *   console.log('Output:', stdout);
 * });
 *
 * proc.on('line-stdout', (line) => {
 *   console.log('Line:', line);
 * });
 *
 * await proc.start();
 * // ... later
 * await proc.stop();
 * ```
 */
export class SubProcess<TSubProcessOptions extends SubProcessOptions = SubProcessOptions> extends EventEmitter {
  proc: ChildProcess | null;
  readonly rep: string;
  private args: string[];
  private cmd: string;
  private opts: TSubProcessOptions;
  private pendingStops: WeakMap<ChildProcess, number>;

  constructor(cmd: string, args: string[] = [], opts?: TSubProcessOptions) {
    super();

    if (!cmd) {
      throw new Error('Command is required');
    }

    if (typeof cmd !== 'string' && !((cmd as any) instanceof String)) {
      throw new Error('Command must be a string');
    }

    if (!Array.isArray(args)) {
      throw new Error('Args must be an array');
    }

    this.cmd = String(cmd);
    this.args = args;
    this.proc = null;
    this.opts = opts ?? ({} as TSubProcessOptions);
    this.pendingStops = new WeakMap();

    this.rep = quote([String(cmd), ...args]);
  }

  get isRunning(): boolean {
    return !!this.proc;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  /**
   * Starts the subprocess and waits for it to be ready.
   *
   * @param startDetector - Function to detect when process is ready, number for delay in ms,
   *                        boolean true to detach immediately, or null for default behavior
   * @param timeoutMs - Maximum time to wait for process to start (in ms), or boolean true to detach
   * @param detach - Whether to detach the process (requires 'detached' option)
   *
   * @throws {Error} When process fails to start or times out
   *
   * @example
   * ```typescript
   * // Wait for any output
   * await proc.start();
   *
   * // Wait 100ms then continue
   * await proc.start(100);
   *
   * // Wait for specific output
   * await proc.start((stdout) => stdout.includes('Server ready'));
   *
   * // With timeout
   * await proc.start(null, 5000);
   * ```
   */
  async start(
    startDetector: StartDetector<TSubProcessOptions> | number | boolean | null = null,
    timeoutMs: number | boolean | null = null,
    detach: boolean = false,
  ): Promise<void> {
    const args = this.parseStartArgs(startDetector, timeoutMs, detach);
    let detector = args.detector;
    args.detector = null;
    const disposers: Array<() => void> = [];
    const spawnErrorRef: {current: NodeJS.ErrnoException | null} = {current: null};

    try {
      await new Promise<void>((resolve, reject) => {
        const spawned = spawn(this.cmd, this.args, this.opts);
        this.proc = spawned;

        this.attachErrorHandler(spawned, (err) => {
          spawnErrorRef.current = err;
          reject(err);
        });
        this.attachOutputHandlers((stdout, stderr) => {
          try {
            if (detector && detector(stdout, stderr)) {
              detector = null;
              resolve();
            }
          } catch (e) {
            detector = null;
            reject(e as Error);
          }

          this.emit('output', stdout, stderr);
        });
        this.attachExitHandler();

        disposers.push(this.watchEarlyExit(spawned, () => Boolean(detector), reject));
        disposers.push(
          this.scheduleStartTimers(
            args,
            Boolean(detector),
            () => resolve(),
            () => {
              detector = null;
              reject(new Error(`The process did not start within ${args.timeoutMs}ms (cmd: '${this.rep}')`));
            },
          ),
        );
      }).finally(() => {
        detector = null;
        for (const dispose of disposers) {
          dispose();
        }
        if (args.detach && this.proc) {
          this.proc.unref();
        }
      });
    } catch (err) {
      if (spawnErrorRef.current && err === spawnErrorRef.current && spawnErrorRef.current.code === 'ENOENT') {
        throw await formatEnoent(spawnErrorRef.current, this.cmd, this.opts?.cwd?.toString());
      }
      throw err;
    }
  }

  /**
   * Stops the running subprocess by sending a signal.
   *
   * If every pending `stop()` call for the current process times out before the
   * process exits, a later exit is no longer classified as `'stop'` and emits
   * `'end'` (for exit code `0`) or `'die'` instead.
   *
   * @param signal - Signal to send to the process (default: 'SIGTERM')
   * @param timeout - Maximum time to wait for process to exit in ms (default: 10000)
   *
   * @throws {Error} When process is not running or doesn't exit within timeout
   *
   * @example
   * ```typescript
   * // Graceful stop with SIGTERM
   * await proc.stop();
   *
   * // Force kill with SIGKILL
   * await proc.stop('SIGKILL');
   *
   * // Custom timeout
   * await proc.stop('SIGTERM', 5000);
   * ```
   */
  async stop(signal: NodeJS.Signals = 'SIGTERM', timeout = 10000): Promise<void> {
    const proc = this.proc;
    if (!proc) {
      throw new Error(`Can't stop process; it's not currently running (cmd: '${this.rep}')`);
    }
    this.pendingStops.set(proc, (this.pendingStops.get(proc) ?? 0) + 1);
    return await new Promise<void>((resolve, reject) => {
      const releasePendingStop = () => {
        const remaining = (this.pendingStops.get(proc) ?? 0) - 1;
        if (remaining > 0) {
          this.pendingStops.set(proc, remaining);
        } else {
          this.pendingStops.delete(proc);
        }
      };
      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        clearTimeout(stopTimeoutTimer);
        proc.off('close', onClose);
        releasePendingStop();
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const stopTimeoutTimer = setTimeout(() => {
        cleanup();
        reject(new Error(`Process didn't end after ${timeout}ms (cmd: '${this.rep}')`));
      }, timeout).unref();
      proc.once('close', onClose);
      try {
        proc.kill(signal);
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  /**
   * Waits for the process to exit and validates its exit code.
   *
   * @param allowedExitCodes - Array of acceptable exit codes (default: [0])
   * @returns Promise resolving to the exit code
   *
   * @throws {Error} When process is not running or exits with disallowed code
   *
   * @example
   * ```typescript
   * // Wait for successful exit (code 0)
   * const code = await proc.join();
   *
   * // Allow multiple exit codes
   * const code = await proc.join([0, 1, 2]);
   * ```
   */
  async join(allowedExitCodes: number[] = [0]): Promise<number | null> {
    if (!this.isRunning) {
      throw new Error(`Cannot join process; it is not currently running (cmd: '${this.rep}')`);
    }

    return await new Promise<number | null>((resolve, reject) => {
      this.proc?.once('exit', (code: number | null) => {
        if (code !== null && !allowedExitCodes.includes(code)) {
          reject(new Error(`Process ended with exitcode ${code} (cmd: '${this.rep}')`));
        } else {
          resolve(code);
        }
      });
    });
  }

  /**
   * Detaches the process so it continues running independently.
   *
   * The process must have been created with the 'detached' option.
   * Once detached, the process will not be killed when the parent exits.
   *
   * @throws {Error} When process was not created with 'detached' option
   */
  detachProcess(): void {
    this.assertDetachable();
    if (this.proc) {
      this.proc.unref();
    }
  }

  private parseStartArgs(
    startDetector: StartDetector<TSubProcessOptions> | number | boolean | null,
    timeoutMs: number | boolean | null,
    detach: boolean,
  ): {
    detector: StartDetector<TSubProcessOptions> | null;
    startDelay: number;
    timeoutMs: number | boolean | null;
    detach: boolean;
  } {
    let startDelay = 10;

    const genericStartDetector: StartDetector<TSubProcessOptions> = (stdout, stderr) => stdout || stderr;
    let detector: StartDetector<TSubProcessOptions> | null = null;

    if (startDetector === null) {
      detector = genericStartDetector;
    }

    if (typeof startDetector === 'number' || (startDetector as any) instanceof Number) {
      startDelay = Number(startDetector);
      detector = null;
    } else if (typeof startDetector === 'function') {
      detector = startDetector;
    }

    if ((typeof startDetector === 'boolean' || (startDetector as any) instanceof Boolean) && Boolean(startDetector)) {
      this.assertDetachable();
      detach = true;
      detector = genericStartDetector;
    } else if ((typeof timeoutMs === 'boolean' || (timeoutMs as any) instanceof Boolean) && Boolean(timeoutMs)) {
      this.assertDetachable();
      detach = true;
      timeoutMs = null;
    }

    return {detector, startDelay, timeoutMs, detach};
  }

  private assertDetachable(): void {
    if (!this.opts.detached) {
      throw new Error(`Unable to detach process that is not started with 'detached' option`);
    }
  }

  private watchEarlyExit(proc: ChildProcess, hasDetector: () => boolean, reject: (reason: Error) => void): () => void {
    // 'close' means the process has ended and all its output is consumed,
    // so a pending detector can never match after that
    const closeHandler = (code: number | null, signal: NodeJS.Signals | null) => {
      if (hasDetector()) {
        reject(
          new Error(
            `Process ended with exitcode ${code}, signal ${signal} before its start was detected (cmd: '${this.rep}')`,
          ),
        );
      }
    };
    const errorHandler = () => {
      if (proc.pid === undefined) {
        proc.off('close', closeHandler);
      }
    };
    proc.once('close', closeHandler);
    // spawn failures are reported by the error handler
    proc.once('error', errorHandler);
    return () => {
      proc.off('close', closeHandler);
      proc.off('error', errorHandler);
    };
  }

  private scheduleStartTimers(
    args: {startDelay: number; timeoutMs: number | boolean | null},
    hasDetector: boolean,
    onDelay: () => void,
    onTimeout: () => void,
  ): () => void {
    const startDelayTimer = hasDetector ? null : setTimeout(onDelay, args.startDelay);
    const startTimeoutTimer =
      typeof args.timeoutMs === 'number' || (args.timeoutMs as any) instanceof Number
        ? setTimeout(onTimeout, Number(args.timeoutMs))
        : null;
    return () => {
      if (startDelayTimer) {
        clearTimeout(startDelayTimer);
      }
      if (startTimeoutTimer) {
        clearTimeout(startTimeoutTimer);
      }
    };
  }

  private attachErrorHandler(proc: ChildProcess, reject: (reason: NodeJS.ErrnoException) => void): void {
    proc.on('error', (err: NodeJS.ErrnoException) => {
      // Only treat errors before spawn succeeded (no pid) as spawn failures.
      // Post-spawn errors (e.g. EPERM from kill()) must not re-enter kill() or
      // strip exit listeners from a still-running child.
      if (proc.pid !== undefined) {
        if (err.code === 'ABORT_ERR') {
          reject(err);
        }
        return;
      }

      proc.removeAllListeners('exit');
      proc.kill('SIGINT');
      proc.unref();
      if (this.proc === proc) {
        this.proc = null;
      }
      // Reject synchronously so start timers cannot win while formatEnoent() checks cwd.
      reject(err);
    });
  }

  private attachExitHandler(): void {
    const proc = this.proc;
    proc?.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.emit('exit', code, signal);

      const expectingExit = (this.pendingStops.get(proc) ?? 0) > 0;
      let event: 'stop' | 'die' | 'end' = expectingExit ? 'stop' : 'die';
      if (!expectingExit && code === 0) {
        event = 'end';
      }
      this.emit(event, code, signal);

      if (this.proc === proc) {
        this.proc = null;
      }
      this.pendingStops.delete(proc);
    });
  }

  private attachOutputHandlers(
    onOutput: (stdout: TOutput<TSubProcessOptions>, stderr: TOutput<TSubProcessOptions>) => void,
  ): void {
    const isBuffer = Boolean(this.opts.isBuffer);
    const encoding = this.opts.encoding || 'utf8';
    const emptyOutput = (isBuffer ? Buffer.alloc(0) : '') as TOutput<TSubProcessOptions>;

    const attach = (streamName: StreamName, stream: Readable) => {
      // StringDecoder keeps incomplete multi-byte sequences between chunks
      const decoder = isBuffer ? null : new StringDecoder(encoding);
      const emitOutput = (data: Buffer | string) =>
        onOutput(
          (streamName === 'stdout' ? data : emptyOutput) as TOutput<TSubProcessOptions>,
          (streamName === 'stderr' ? data : emptyOutput) as TOutput<TSubProcessOptions>,
        );
      stream.on('data', (chunk: Buffer) => {
        if (!decoder) {
          emitOutput(chunk);
          return;
        }
        const text = decoder.write(chunk);
        if (text) {
          emitOutput(text);
        }
      });
      if (decoder) {
        stream.on('end', () => {
          const rest = decoder.end();
          if (rest) {
            emitOutput(rest);
          }
        });
      }
      this.attachLineHandler(streamName, stream);
    };

    if (this.proc?.stdout) {
      attach('stdout', this.proc.stdout);
    }
    if (this.proc?.stderr) {
      attach('stderr', this.proc.stderr);
    }
  }

  private attachLineHandler(streamName: StreamName, input: Readable): void {
    const rl = createInterface({input});
    rl.on('line', (line) => {
      if (this.listenerCount(`lines-${streamName}`)) {
        this.emit(`lines-${streamName}`, [line]);
      }
      this.emit(`line-${streamName}`, line);
      if (this.listenerCount('stream-line')) {
        this.emitLines(streamName, line);
      }
    });
  }

  private emitLines(streamName: StreamName, lines: Iterable<string> | string): void {
    const doEmit = (line: string) => this.emit('stream-line', `[${streamName.toUpperCase()}] ${line}`);

    if (typeof lines === 'string' || (lines as any) instanceof String) {
      doEmit(lines as string);
    } else {
      for (const line of lines) {
        doEmit(line);
      }
    }
  }
}
