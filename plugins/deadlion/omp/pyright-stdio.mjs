import { spawn } from 'node:child_process';

const MAX_BYTES = 8 << 20;
const HEADER = Buffer.from('\r\n\r\n');

// Fixed-size header and one allocation per body, regardless of pipe chunking.
function decoder(receive) {
  const header = Buffer.alloc(256);
  let used = 0, body;
  return chunk => {
    for (let at = 0; at < chunk.length;) {
      if (!body) {
        if (used === header.length) throw new Error('Pyright LSP header too large');
        header[used++] = chunk[at++];
        if (used < 4 || !header.subarray(used - 4, used).equals(HEADER)) continue;
        const match = /^Content-Length: (\d+)\r\n\r\n$/i.exec(header.toString('ascii', 0, used));
        if (!match || Number(match[1]) <= 0 || Number(match[1]) > MAX_BYTES)
          throw new Error('Invalid Pyright LSP frame');
        body = Buffer.allocUnsafe(Number(match[1]));
        used = 0;
      }
      const count = chunk.copy(body, used, at, at + body.length - used);
      used += count;
      at += count;
      if (used < body.length) continue;
      receive(JSON.parse(body.toString('utf8')));
      body = undefined;
      used = 0;
    }
  };
}

function rpc(child, onMessage) {
  const pending = new Map();
  let id = 0, sent = 0;
  const send = fields => {
    const body = Buffer.from(JSON.stringify({jsonrpc: '2.0', ...fields}));
    if ((sent += body.length) > MAX_BYTES) throw new Error('Pyright LSP input limit');
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin.write(body);
  };
  const receive = msg => {
    if (msg.jsonrpc !== '2.0') throw new Error('Invalid Pyright RPC');
    if (msg.method) {
      const result = onMessage(msg);
      if (msg.id !== undefined) send({id: msg.id, result});
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter || msg.error || !Object.hasOwn(msg, 'result'))
      throw new Error('Unexpected Pyright response: ' + (msg.error?.message ?? msg.id));
    pending.delete(msg.id);
    waiter(msg.result);
  };
  const request = (method, params) => new Promise(resolve => {
    pending.set(++id, resolve);
    send({id, method, params});
  });
  return {receive, request, notify: (method, params) => send({method, params})};
}

export async function withPyrightSession(command, signal, onMessage, use) {
  signal.throwIfAborted();
  const child = spawn(command[0], command.slice(1), {cwd: '/', env: {}, detached: true, stdio: 'pipe'});
  const channel = rpc(child, onMessage);
  let fail, stderr = '', bytes = 0;
  const failure = new Promise((_, reject) => {fail = reject;});
  const closed = new Promise(resolve => child.once('close', code => {
    fail(new Error(`Pyright process exited (${code}): ${stderr.trim()}`));
    resolve();
  }));
  const parse = decoder(channel.receive);
  const collect = (stream, consume) => stream.on('data', chunk => {
    try {
      if ((bytes += chunk.length) > MAX_BYTES) throw new Error('Pyright output limit');
      consume(chunk);
    } catch (error) { fail(error); }
  });
  collect(child.stdout, parse);
  collect(child.stderr, chunk => { stderr = (stderr + chunk.toString()).slice(-2048); });
  child.once('error', fail);
  child.stdin.on('error', fail);
  const abort = () => fail(signal.reason);
  signal.addEventListener('abort', abort, {once: true});
  try { return await Promise.race([failure, use(channel)]); }
  finally {
    signal.removeEventListener('abort', abort);
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await closed;
  }
}
