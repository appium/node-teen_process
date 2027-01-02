import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import {describe, it, beforeEach, afterEach} from 'node:test';
import {fileURLToPath} from 'node:url';

import {exec, SubProcess} from '../lib/index.js';
import {getFixture} from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Windows doesn't understand SIGHUP
const stopSignal = process.platform === 'win32' ? 'SIGTERM' : 'SIGHUP';

describe('SubProcess', function () {
  it('should throw an error if initialized without a command', function () {
    assert.throws(() => {
      // @ts-expect-error - testing invalid input
      new SubProcess();
    });
  });
  it('should throw an error if initialized with a bad command', function () {
    assert.throws(() => {
      // @ts-expect-error - testing invalid input
      new SubProcess({lol: true});
    });
    assert.throws(() => {
      // @ts-expect-error - testing invalid input
      new SubProcess(1);
    });
  });
  it('should throw an error if initialized with bad args', function () {
    assert.throws(() => {
      // @ts-expect-error - testing invalid input
      new SubProcess('ls', 'foo');
    });
    assert.throws(() => {
      // @ts-expect-error - testing invalid input
      new SubProcess('ls', 1);
    });
    assert.throws(() => {
      // @ts-expect-error - testing invalid input
      new SubProcess('ls', {});
    });
  });
  it('should default args list to []', function () {
    const x = new SubProcess('ls');
    assert.deepStrictEqual((x as any).args, []);
  });
  it('should default opts dict to {}', function () {
    const x = new SubProcess('ls');
    assert.deepStrictEqual((x as any).opts, {});
  });
  it('should pass opts to spawn', async function () {
    const cwd = path.resolve(await getFixture('.'));
    const subproc = new SubProcess('ls', [], {cwd});
    let lines: string[] = [];
    subproc.on('lines-stdout', (newLines: string[]) => {
      lines = lines.concat(newLines);
    });
    await subproc.start(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(lines.includes('bad_exit.sh'));
    assert.ok(lines.includes('bigbuffer.js'));
    assert.ok(lines.includes('echo.sh'));
    try {
      // possible, but unlikely, that this is still running
      await subproc.stop();
    } catch {}
  });

  describe('#start', function () {
    let s: InstanceType<typeof SubProcess> | null;

    beforeEach(function () {
      s = null;
    });

    afterEach(async function () {
      if (s) {
        try {
          await s.stop();
        } catch {}
      }
    });

    it('should throw an error if command fails on startup', async function () {
      s = new SubProcess('blargimarg');
      await assert.rejects(s.start(), /not found/i);
    });
    it('should have a default startDetector of waiting for output', async function () {
      let hasData = false;
      s = new SubProcess('ls');
      s.on('output', (stdout: string | Buffer) => {
        if (stdout) {
          hasData = true;
        }
      });
      await s.start();
      assert.strictEqual(hasData, true);
    });
    it('should interpret a numeric startDetector as a start timeout', async function () {
      let hasData = false;
      s = new SubProcess(await getFixture('sleepyproc'), ['ls']);
      s.on('output', (stdout: string | Buffer) => {
        if (stdout) {
          hasData = true;
        }
      });
      await s.start(0);
      assert.strictEqual(hasData, false);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.strictEqual(hasData, true);
    });
    it('should fail even with a start timeout of 0 when command is bad', async function () {
      s = new SubProcess('blargimarg');
      await assert.rejects(s.start(0));
    });
    it('should be able to provide a custom startDetector function', async function () {
      const sd = (stdout: string | Buffer) => stdout;
      let hasData = false;
      s = new SubProcess('ls');
      s.on('output', (stdout: string | Buffer) => {
        if (stdout) {
          hasData = true;
        }
      });
      await s.start(sd);
      assert.strictEqual(hasData, true);
    });
    it('should pass on custom errors from startDetector', async function () {
      const sd = () => {
        throw new Error('foo');
      };
      s = new SubProcess('ls');
      await assert.rejects(s.start(sd), /foo/);
    });
    it('should time out starts that take longer than specified ms', async function () {
      const sd = (stdout: string | Buffer) => {
        if (typeof stdout === 'string') {
          return stdout.includes('nothere');
        }
        return false;
      };
      s = new SubProcess(await getFixture('sleepyproc'), ['ls']);
      const start = Date.now();
      await assert.rejects(s.start(sd, 500), /process did not start within/i);
      assert.ok(Date.now() - start < 600);
    });
    it('should reject if the process ends before a custom startDetector matches', async function () {
      const sd = (stdout: string | Buffer) => String(stdout).startsWith('Starting ');
      s = new SubProcess(process.execPath, [
        '-e',
        'console.error("cannot open shared object file"); process.exit(127)',
      ]);
      await assert.rejects(s.start(sd), /ended with exitcode 127.* before its start was detected/i);
      assert.strictEqual(s.isRunning, false);
    });
    it('should reject if the process ends without any output for the default startDetector', async function () {
      s = new SubProcess(process.execPath, ['-e', '']);
      await assert.rejects(s.start(), /ended with exitcode 0.* before its start was detected/i);
    });
    it('should reject before the start timeout if the process has already ended', async function () {
      const sd = (stdout: string | Buffer) => String(stdout).includes('nothere');
      s = new SubProcess(process.execPath, ['-e', 'console.log("foo")']);
      const start = Date.now();
      await assert.rejects(s.start(sd, 30000), /before its start was detected/i);
      assert.ok(Date.now() - start < 10000);
    });
    it('should reject with ENOENT even with start(0) and cwd when fs.stat is slow', async function (t) {
      let resolveStat!: (value: any) => void;
      const statPromise = new Promise<any>((resolve) => {
        resolveStat = resolve;
      });
      t.mock.method(fs, 'stat', () => statPromise);

      s = new SubProcess('blargimarg', [], {cwd: __dirname});
      const startPromise = s.start(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      resolveStat({isDirectory: () => true});

      await assert.rejects(startPromise, (err: NodeJS.ErrnoException) => {
        assert.strictEqual(err.code, 'ENOENT');
        assert.match(err.message, /not found/i);
        return true;
      });
      assert.strictEqual(s.isRunning, false);
    });
    it('should reject with ENOENT instead of start timeout when fs.stat outlasts timeoutMs', async function (t) {
      let rejectStat!: (reason: Error) => void;
      const statPromise = new Promise<any>((_resolve, reject) => {
        rejectStat = reject;
      });
      t.mock.method(fs, 'stat', () => statPromise);

      s = new SubProcess('blargimarg', [], {cwd: path.join(__dirname, 'missing-cwd')});
      const startPromise = s.start(() => false, 10);
      await new Promise((resolve) => setTimeout(resolve, 30));
      rejectStat(Object.assign(new Error('ENOENT'), {code: 'ENOENT'}));

      await assert.rejects(startPromise, (err: NodeJS.ErrnoException) => {
        assert.strictEqual(err.code, 'ENOENT');
        assert.match(err.message, /working directory.*does not exist/i);
        return true;
      });
      assert.strictEqual(s.isRunning, false);
    });
    it('should not rewrite an ENOENT error thrown by a custom startDetector', async function () {
      s = new SubProcess(process.execPath, ['-e', 'console.log("hi")']);
      await assert.rejects(
        s.start(() => {
          throw Object.assign(new Error('detector enoent'), {code: 'ENOENT'});
        }),
        /detector enoent/,
      );
    });
    const waitForOutput = (subproc: SubProcess, text: string) =>
      new Promise<void>((resolve) => {
        const listener = (stdout: string | Buffer) => {
          if (String(stdout).includes(text)) {
            subproc.off('output', listener);
            resolve();
          }
        };
        subproc.on('output', listener);
      });

    it('should stop invoking startDetector and detach listeners after start times out', async function (t) {
      let calls = 0;
      t.mock.timers.enable({apis: ['setTimeout']});
      s = new SubProcess(process.execPath, [
        '-e',
        'console.log("first"); process.stdin.once("data", () => console.log("second"));',
      ]);
      const firstOutput = once(s, 'output');
      const startPromise = s.start((stdout: string | Buffer) => {
        calls++;
        return String(stdout).includes('never');
      }, 50);
      await firstOutput;
      const closeListenersBefore = s.proc!.listenerCount('close');
      const errorListenersBefore = s.proc!.listenerCount('error');
      const callsBeforeTimeout = calls;
      assert.ok(callsBeforeTimeout >= 1);

      t.mock.timers.tick(50);
      await assert.rejects(startPromise, /process did not start within/i);
      assert.strictEqual(s.proc!.listenerCount('close'), closeListenersBefore - 1);
      assert.strictEqual(s.proc!.listenerCount('error'), errorListenersBefore - 1);

      const secondOutput = waitForOutput(s, 'second');
      const exited = once(s, 'exit');
      s.proc!.stdin!.end('go\n');
      await secondOutput;
      await exited;
      assert.strictEqual(calls, callsBeforeTimeout);
    });
    it('should stop invoking startDetector and detach listeners after startDetector throws', async function () {
      let calls = 0;
      s = new SubProcess(process.execPath, [
        '-e',
        'console.log("first"); process.stdin.once("data", () => console.log("second"));',
      ]);
      const startPromise = s.start(() => {
        calls++;
        throw new Error('detector failed');
      });
      const closeListenersBefore = s.proc!.listenerCount('close');
      const errorListenersBefore = s.proc!.listenerCount('error');
      await assert.rejects(startPromise, /detector failed/);
      assert.strictEqual(calls, 1);
      assert.strictEqual(s.proc!.listenerCount('close'), closeListenersBefore - 1);
      assert.strictEqual(s.proc!.listenerCount('error'), errorListenersBefore - 1);

      const secondOutput = waitForOutput(s, 'second');
      const exited = once(s, 'exit');
      s.proc!.stdin!.end('go\n');
      await secondOutput;
      await exited;
      assert.strictEqual(calls, 1);
    });
  });

  describe('listening for data', function () {
    let subproc: InstanceType<typeof SubProcess> | undefined;
    afterEach(async function () {
      try {
        if (subproc) {
          await subproc.stop();
        }
      } catch {}
    });
    it('should get output as params', async function () {
      subproc = new SubProcess(await getFixture('sleepyproc'), ['ls', path.resolve(__dirname)]);
      const output: (string | Buffer)[] = [];
      subproc.on('output', (stdout: string | Buffer) => {
        output.push(stdout);
      });
      await subproc.start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(typeof output[0], 'string');
      assert.ok((output[0] as string).includes('subproc.spec'));
    });
    it('should get output as params with args', async function () {
      subproc = new SubProcess(await getFixture('echo'), ['foo', 'bar']);
      const outputs: Array<{stdout: string | Buffer; stderr: string | Buffer}> = [];
      subproc.on('output', (stdout: string | Buffer, stderr: string | Buffer) => {
        // We expect two invocations, one with stdout and one with stderr
        outputs.push({stdout, stderr});
      });
      await subproc.start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(outputs.length > 0);
      assert.strictEqual(
        outputs.some((o) => o.stdout?.toString().trim() === 'foo'),
        true,
      );
      assert.strictEqual(
        outputs.some((o) => o.stderr?.toString().trim() === 'bar'),
        true,
      );
    });
    it('should get output as buffer', async function () {
      subproc = new SubProcess(await getFixture('echo'), ['foo'], {isBuffer: true});
      const output: (string | Buffer)[] = [];
      subproc.on('output', (stdout: string | Buffer) => {
        output.push(stdout);
      });
      await subproc.start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(output[0] instanceof Buffer);
      assert.strictEqual(output[0].toString().trim(), 'foo');
    });
    it('should not corrupt multi-byte characters split across chunks', async function () {
      const child = `
        const buf = Buffer.from('Café 日本\\n');
        const split = buf.indexOf(0xe6) + 1;
        process.stdout.write(buf.subarray(0, split));
        setTimeout(() => process.stdout.write(buf.subarray(split)), 50);
      `;
      subproc = new SubProcess(process.execPath, ['-e', child]);
      let out = '';
      subproc.on('output', (stdout: string) => {
        out += stdout;
      });
      const exited = new Promise((resolve) => subproc!.on('exit', resolve));
      await subproc.start(0);
      await exited;
      assert.strictEqual(out, 'Café 日本\n');
    });
    it('should pass uncorrupted multi-byte text to a custom startDetector', async function () {
      const child = `
        const buf = Buffer.from('Café 日本\\n');
        const split = buf.indexOf(0xe6) + 1;
        process.stdout.write(buf.subarray(0, split));
        setTimeout(() => process.stdout.write(buf.subarray(split)), 50);
        setTimeout(() => {}, 1000);
      `;
      subproc = new SubProcess(process.execPath, ['-e', child]);
      const seen: string[] = [];
      await subproc.start((stdout: string) => {
        seen.push(stdout);
        return stdout.includes('日本');
      }, 5000);
      assert.deepStrictEqual(seen, ['Café ', '日本\n']);
    });
    it('should not corrupt multi-byte characters split across chunks in stderr', async function () {
      const child = `
        const buf = Buffer.from('Café 日本\\n');
        const split = buf.indexOf(0xe6) + 1;
        process.stderr.write(buf.subarray(0, split));
        setTimeout(() => process.stderr.write(buf.subarray(split)), 50);
      `;
      subproc = new SubProcess(process.execPath, ['-e', child]);
      const chunks: string[] = [];
      subproc.on('output', (_stdout: string, stderr: string) => {
        chunks.push(stderr);
      });
      const exited = new Promise((resolve) => subproc!.on('exit', resolve));
      await subproc.start(0);
      await exited;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(chunks.join(''), 'Café 日本\n');
      assert.ok(chunks.every((c) => c !== ''));
    });
    it('should flush an incomplete trailing multi-byte sequence', async function () {
      subproc = new SubProcess(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0x61, 0xe6]))']);
      let out = '';
      subproc.on('output', (stdout: string) => {
        out += stdout;
      });
      const exited = new Promise((resolve) => subproc!.on('exit', resolve));
      await subproc.start(0);
      await exited;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(out, 'a\ufffd');
    });
    it('should respect a custom encoding when decoding split chunks', async function () {
      const child = `
        const buf = Buffer.from('日本', 'utf16le');
        process.stdout.write(buf.subarray(0, 1));
        setTimeout(() => process.stdout.write(buf.subarray(1)), 50);
      `;
      subproc = new SubProcess(process.execPath, ['-e', child], {encoding: 'utf16le'});
      let out = '';
      subproc.on('output', (stdout: string) => {
        out += stdout;
      });
      const exited = new Promise((resolve) => subproc!.on('exit', resolve));
      await subproc.start(0);
      await exited;
      assert.strictEqual(out, '日本');
    });
    it('should get output by lines', async function () {
      subproc = new SubProcess('ls', [path.resolve(__dirname)]);
      let lines: string[] = [];
      subproc.on('lines-stdout', (newLines: string[]) => {
        lines = lines.concat(newLines);
      });
      await subproc.start(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const name of ['circular-buffer.spec', 'exec.spec', 'fixtures', 'helpers', 'subproc.spec']) {
        assert.strictEqual(
          lines.some((line) => line.includes(name)),
          true,
        );
      }
    });
  });

  describe('#stop', function () {
    it('should send the right signal to stop a proc', async function () {
      const subproc = new SubProcess('tail', ['-f', path.resolve(__filename)]);
      let exitSignal: string | null;
      subproc.on('exit', (code: number | null, signal: string | null) => {
        exitSignal = signal;
      });
      await subproc.start();
      await subproc.stop(stopSignal);
      assert.strictEqual(exitSignal!, stopSignal);
    });

    it('should time out if stop doesnt complete fast enough', async function () {
      const subproc = new SubProcess(await getFixture('traphup'), ['tail', '-f', path.resolve(__filename)]);
      await subproc.start();
      await assert.rejects(subproc.stop(stopSignal, 1), /Process didn't end/);

      // need to kill the process
      // 1 for the trap, 1 for the tail
      if (subproc.isRunning) {
        try {
          await exec('kill', ['-9', String(subproc.pid! + 1)]);
        } catch {}
        try {
          await exec('kill', ['-9', String(subproc.pid!)]);
        } catch {}
      }
    });

    it('should reset pending stop state and emit die when a process exits after stop times out', async function () {
      const subproc = new SubProcess(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 10000);']);
      let dieCaught = false;
      let stopCaught = false;
      subproc.on('die', () => {
        dieCaught = true;
      });
      subproc.on('stop', () => {
        stopCaught = true;
      });
      await subproc.start((stdout) => stdout.includes('ready'), 5000);
      const exited = new Promise<void>((resolve) => subproc.once('exit', () => resolve()));
      // Simulate a process that ignores the stop signal
      subproc.proc!.kill = () => false;
      try {
        await assert.rejects(subproc.stop('SIGTERM', 25), /Process didn't end/);
      } finally {
        if (subproc.pid) {
          process.kill(subproc.pid, 'SIGKILL');
        }
      }
      await exited;
      assert.strictEqual(dieCaught, true);
      assert.strictEqual(stopCaught, false);
    });

    it('should still emit stop when one stop() times out while another stop() is pending', async function () {
      const subproc = new SubProcess(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 10000);']);
      let dieCaught = false;
      let stopCaught = false;
      subproc.on('die', () => {
        dieCaught = true;
      });
      subproc.on('stop', () => {
        stopCaught = true;
      });
      await subproc.start((stdout) => stdout.includes('ready'), 5000);
      const realKill = subproc.proc!.kill.bind(subproc.proc!);
      subproc.proc!.kill = () => false;
      const longStop = subproc.stop('SIGTERM', 5000);
      try {
        await assert.rejects(subproc.stop('SIGINT', 25), /Process didn't end/);
      } finally {
        realKill('SIGKILL');
      }
      await longStop;
      assert.strictEqual(stopCaught, true);
      assert.strictEqual(dieCaught, false);
    });

    it('should emit stop for a restarted process when the previous stop times out', async function (t) {
      const subproc = new SubProcess(process.execPath, ['-e', 'process.stdin.resume(); console.log("ready");']);
      t.after(() => subproc.proc?.stdin?.end());
      await subproc.start();

      // Simulate a descendant keeping stdout open after the first child exits.
      const first = subproc.proc!;
      const emit = first.emit.bind(first);
      t.mock.method(first, 'emit', (event: string, ...args: unknown[]) => event !== 'close' && emit(event, ...args));
      t.mock.timers.enable({apis: ['setTimeout']});
      const exited = once(first, 'exit');
      const firstStop = subproc.stop('SIGTERM', 25);
      await exited;

      await subproc.start();
      const events: string[] = [];
      for (const event of ['stop', 'end', 'die']) {
        subproc.on(event, () => events.push(event));
      }
      // Keep the second child alive until the first stop times out, then let it exit cleanly.
      const second = subproc.proc!;
      t.mock.method(second, 'kill', () => true);
      const secondStop = subproc.stop();
      t.mock.timers.tick(25);
      await assert.rejects(firstStop, /Process didn't end/);
      second.stdin!.end();
      await secondStop;
      assert.deepStrictEqual(events, ['stop']);
    });

    it('should release pending stop state, timer, and close listener when kill throws', async function (t) {
      const clearTimeoutSpy = t.mock.method(globalThis, 'clearTimeout');
      for (const [exitCode, expectedEvent] of [
        [0, 'end'],
        [2, 'die'],
      ] as const) {
        const subproc = new SubProcess(process.execPath, [
          '-e',
          `console.log("ready"); process.stdin.once("data", () => process.exit(${exitCode}));`,
        ]);
        t.after(() => subproc.proc?.stdin?.end());
        const events: string[] = [];
        for (const event of ['stop', 'end', 'die']) {
          subproc.on(event, () => events.push(event));
        }
        await subproc.start((stdout) => stdout.includes('ready'), 5000);
        const closeListenersBefore = subproc.proc!.listenerCount('close');
        const clearCallsBefore = clearTimeoutSpy.mock.callCount();

        await assert.rejects(subproc.stop('NOT_A_REAL_SIGNAL' as NodeJS.Signals, 5000), {
          code: 'ERR_UNKNOWN_SIGNAL',
        });
        assert.strictEqual(subproc.proc!.listenerCount('close'), closeListenersBefore);
        assert.strictEqual(clearTimeoutSpy.mock.callCount(), clearCallsBefore + 1);

        const exited = once(subproc, 'exit');
        subproc.proc!.stdin!.end('go\n');
        await exited;
        assert.deepStrictEqual(events, [expectedEvent]);
      }
    });

    it('should ignore post-spawn error events instead of re-entering kill or clearing exit listeners', async function (t) {
      const subproc = new SubProcess(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000);']);
      t.after(() => subproc.proc?.kill());
      const events: string[] = [];
      for (const event of ['stop', 'end', 'die']) {
        subproc.on(event, () => events.push(event));
      }
      await subproc.start((stdout) => stdout.includes('ready'), 5000);
      assert.ok(subproc.pid !== null);
      const killSpy = t.mock.method(subproc.proc!, 'kill');

      const err = Object.assign(new Error('kill EPERM'), {code: 'EPERM'});
      subproc.proc!.emit('error', err);

      assert.strictEqual(killSpy.mock.callCount(), 0);
      assert.strictEqual(subproc.isRunning, true);

      killSpy.mock.restore();
      await subproc.stop();
      assert.deepStrictEqual(events, ['stop']);
    });

    it('should reject pending detector startup with ABORT_ERR when aborted after spawn', async function (t) {
      const controller = new AbortController();
      const child = new SubProcess(process.execPath, ['-e', 'process.stdin.resume()'], {
        signal: controller.signal,
      });
      t.after(() => child.proc?.kill());
      const starting = child.start(() => false, 5000);
      await once(child.proc!, 'spawn');
      const killSpy = t.mock.method(child.proc!, 'kill');
      controller.abort();
      await assert.rejects(starting, {code: 'ABORT_ERR'});
      // Only Node's built-in AbortSignal handler should call kill(), not attachErrorHandler ('SIGINT')
      assert.strictEqual(killSpy.mock.callCount(), 1);
      assert.ok(killSpy.mock.calls.every((call) => call.arguments[0] !== 'SIGINT'));
    });

    it('should reject pending delay startup with ABORT_ERR when aborted after spawn', async function (t) {
      const controller = new AbortController();
      const child = new SubProcess(process.execPath, ['-e', 'process.stdin.resume()'], {
        signal: controller.signal,
      });
      t.after(() => child.proc?.kill());
      const starting = child.start(200);
      await once(child.proc!, 'spawn');
      controller.abort();
      await assert.rejects(starting, {code: 'ABORT_ERR'});
    });

    it('should still reject pending detector startup on close after nonfatal post-spawn error', async function (t) {
      const child = new SubProcess(process.execPath, ['-e', 'process.stdin.resume()']);
      t.after(() => child.proc?.kill());
      const starting = child.start(() => false, 5000);
      await once(child.proc!, 'spawn');
      const err = Object.assign(new Error('kill EPERM'), {code: 'EPERM'});
      child.proc!.emit('error', err);
      child.proc!.stdin!.end();
      await assert.rejects(starting, /Process ended with exitcode .* before its start was detected/);
    });

    it('should error if there is no process to stop', async function () {
      const subproc = new SubProcess('ls');
      await assert.rejects(subproc.stop(), /Can't stop/);
      await subproc.start();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await assert.rejects(subproc.stop(), /Can't stop/);
    });
  });

  describe('#join', function () {
    it('should fail if the #start has not yet been called', async function () {
      const proc = new SubProcess(await getFixture('sleepyproc.sh'), ['ls']);
      await assert.rejects(proc.join(), /Cannot join/);
    });

    it('should wait until the process has been finished', async function () {
      const proc = new SubProcess(await getFixture('sleepyproc'), ['ls']);
      const now = Date.now();
      await proc.start(0);
      await proc.join();
      const diff = Date.now() - now;
      assert.ok(diff > 1000);
    });

    it('should throw if process ends with a invalid exitcode', async function () {
      const proc = new SubProcess(await getFixture('bad_exit'));
      await proc.start(0);
      await assert.rejects(proc.join(), /Process ended with exitcode/);
    });

    it('should NOT throw if process ends with a custom allowed exitcode', async function () {
      const proc = new SubProcess(await getFixture('bad_exit'));
      await proc.start(0);
      assert.strictEqual(await proc.join([1]), 1);
    });
  });

  describe('#emitLines', function () {
    it('should emit single lines with stream in front', async function () {
      const proc = new SubProcess(await getFixture('sleepyproc.sh'), ['ls']);
      const lines: string[] = [];
      proc.on('stream-line', lines.push.bind(lines));
      await proc.start();
      await proc.stop();
      assert.ok(lines.length > 5);
      assert.strictEqual(lines[0].slice(0, 8), '[STDOUT]');
    });
  });

  describe('on exit / die', function () {
    it('should emit exit/end and no stop/die in normal exits', async function () {
      const proc = new SubProcess(await getFixture('sleepyproc'), ['ls']);
      let exitCaught: [number | null, string | null] = [null, null];
      let dieCaught = false;
      let stopCaught = false;
      let endCaught = false;
      proc.on('exit', (code: number | null, signal: string | null) => {
        exitCaught = [code, signal];
      });
      proc.on('die', () => {
        dieCaught = true;
      });
      proc.on('stop', () => {
        stopCaught = true;
      });
      proc.on('end', () => {
        endCaught = true;
      });
      await proc.start();
      await proc.join();
      assert.deepStrictEqual(exitCaught, [0, null]);
      assert.strictEqual(dieCaught, false);
      assert.strictEqual(stopCaught, false);
      assert.strictEqual(endCaught, true);
    });

    it('should emit exit/stop and no end/die when we stop a proc', async function () {
      const proc = new SubProcess('tail', ['-f', path.resolve(__filename)]);
      let exitCaught: [number | null, string | null] = [null, null];
      let dieCaught = false;
      let stopCaught: [number | null, string | null] = [null, null];
      let endCaught = false;
      proc.on('exit', (code: number | null, signal: string | null) => {
        exitCaught = [code, signal];
      });
      proc.on('stop', (code: number | null, signal: string | null) => {
        stopCaught = [code, signal];
      });
      proc.on('die', () => {
        dieCaught = true;
      });
      proc.on('end', () => {
        endCaught = true;
      });
      await proc.start();
      await proc.stop();
      assert.deepStrictEqual(exitCaught, [null, 'SIGTERM']);
      assert.deepStrictEqual(stopCaught, exitCaught);
      assert.strictEqual(dieCaught, false);
      assert.strictEqual(endCaught, false);
    });

    it('should emit exit/die and no stop/end when a proc is killed externally', async function () {
      const proc = new SubProcess('tail', ['-f', path.resolve(__filename)]);
      let exitCaught: [number | null, string | null] = [null, null];
      let dieCaught: [number | null, string | null] = [null, null];
      let stopCaught = false;
      let endCaught = false;
      proc.on('exit', (code: number | null, signal: string | null) => {
        exitCaught = [code, signal];
      });
      proc.on('die', (code: number | null, signal: string | null) => {
        dieCaught = [code, signal];
      });
      proc.on('stop', () => {
        stopCaught = true;
      });
      proc.on('end', () => {
        endCaught = true;
      });
      await proc.start();
      await exec('pkill', ['-f', `tail -f ${path.resolve(__filename)}`]);
      try {
        await proc.join();
      } catch {}
      assert.deepStrictEqual(exitCaught, [null, 'SIGTERM']);
      assert.deepStrictEqual(dieCaught, exitCaught);
      assert.strictEqual(stopCaught, false);
      assert.strictEqual(endCaught, false);
    });
  });

  describe('#detachProcess', function () {
    let s: SubProcess | null;
    beforeEach(function () {
      s = null;
    });

    afterEach(async function () {
      try {
        await s?.stop();
      } catch {}
    });

    it('should throw error if called when process not started detached', async function () {
      const proc = new SubProcess('tail', ['-f', path.resolve(__filename)]);
      s = proc;
      await proc.start();
      assert.throws(() => proc.detachProcess(), /Unable to detach process that is not started with 'detached' option/);
    });
  });
});
