import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const stepTimeout = 10_000;

export async function retry(check, description, signal) {
  const deadline = Date.now() + stepTimeout;
  do {
    signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    await delay(50, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`等待超时：${description}`);
}

export function launch(command, args, env) {
  const child = spawn(command, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  for (const name of Object.keys(output)) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk) => { output[name] = (output[name] + chunk).slice(-16_384); });
  }
  let spawnError;
  child.once('error', (error) => { spawnError = error; });
  const closed = new Promise((resolve) => child.once('close', resolve));

  function signalGroup(signal) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }

  function waitForClose() {
    return Promise.race([closed.then(() => true), delay(1_500, false, { ref: false })]);
  }

  return {
    async ready(pattern, stream, signal) {
      try {
        return await retry(() => {
          if (spawnError) throw spawnError;
          const matches = output[stream].match(pattern);
          if (matches) return matches[1];
          if (child.exitCode !== null || child.signalCode) throw new Error('进程提前退出');
        }, `启动 ${command}`, signal);
      } catch (error) {
        throw new Error(`${command} 启动失败\n${output.stdout}${output.stderr}`, { cause: error });
      }
    },
    async stop() {
      signalGroup('SIGTERM');
      if (await waitForClose()) return;
      signalGroup('SIGKILL');
      if (!await waitForClose()) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        throw new Error(`${command} 子进程未在时限内关闭`);
      }
    },
  };
}

export async function chromeExecutable() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const command of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
    for (const directory of (process.env.PATH ?? '').split(delimiter)) {
      const path = join(directory, command);
      try {
        await access(path, constants.X_OK);
        return path;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
      }
    }
  }
  throw new Error('找不到 Chromium 或 Google Chrome，请设置 CHROME_BIN');
}

export class BrowserPage {
  constructor(url, signal) {
    this.signal = signal;
    this.socket = new WebSocket(url);
    this.requests = new Map();
    this.exceptions = [];
    this.serial = 0;
    this.socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails;
        this.exceptions.push(details.exception?.description ?? details.text);
      }
      const request = this.requests.get(message.id);
      if (!request) return;
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
    this.socket.addEventListener('close', () => {
      for (const request of this.requests.values()) request.reject(new Error('Chrome 调试连接已关闭'));
    });
  }

  async connect() {
    await retry(() => {
      if (this.socket.readyState >= WebSocket.CLOSING) throw new Error('Chrome 调试连接失败');
      return this.socket.readyState === WebSocket.OPEN;
    }, '连接浏览器', this.signal);
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
  }

  async send(method, params = {}) {
    const id = ++this.serial;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(stepTimeout)]);
    signal.throwIfAborted();
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        abort = () => reject(new Error(`${method} 未完成`, { cause: signal.reason }));
        signal.addEventListener('abort', abort, { once: true });
        this.requests.set(id, { resolve, reject });
        this.socket.send(JSON.stringify({ id, method, params }));
      });
    } finally {
      signal.removeEventListener('abort', abort);
      this.requests.delete(id);
    }
  }

  close() {
    this.socket.close();
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async until(expression, description) {
    return retry(async () => {
      try {
        return await this.evaluate(expression);
      } catch (error) {
        if (!/execution context|target navigated/i.test(error.message)) throw error;
      }
    }, description, this.signal);
  }

  async click(selector) {
    await this.until(`document.querySelector(${JSON.stringify(selector)})?.matches(':not(:disabled)')`, selector);
    await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }

  async upload(kind, path) {
    await this.click(`[data-action="upload"][data-kind="${kind}"]`);
    const { root } = await this.send('DOM.getDocument');
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
    await this.send('DOM.setFileInputFiles', { nodeId, files: [path] });
  }
}
