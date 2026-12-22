'use strict';
// Desktop owns the lifetime of this stdio pipe. Only the private loopback
// transport is different. Forward messages verbatim, including future fields.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { createInterface } = require('node:readline');
const dir = path.dirname(__dirname);
const keyPath = path.join(dir, 'session-' + process.pid + '.key');
const descriptor = path.join(dir, 'session-' + process.pid + '.json');
const secret = randomBytes(32).toString('base64url');
const [cli,...original] = process.argv.slice(2);
let child, socket, established = false, closing = false, deadline;
function cleanup() {
  for (const filename of [descriptor, descriptor + '.tmp', keyPath]) {
    try { fs.unlinkSync(filename); } catch {}
  }
}
function finish(code) {
  if (closing) return;
  closing = true;
  clearTimeout(deadline);
  try { socket?.terminate(); } catch {}
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    child.once('exit', () => process.exit(code));
    child.kill();
    setTimeout(() => process.exit(code === 78 ? 1 : code), 4000).unref();
  } else process.exit(code);
}
function fail() { finish(established ? 1 : 78); }
process.on('exit',cleanup);
process.on('uncaughtException',fail);
process.on('SIGTERM',() => finish(0));
process.stdout.on('error',() => finish(0));
process.stdin.on('error',() => finish(0));
const WebSocket = require('ws');
const args = original.filter(arg => arg !== '--stdio');
const app = JSON.parse(fs.readFileSync(path.join(__dirname,'install.json'),'utf8').replace(/^\uFEFF/,''));
if (!fs.existsSync(app.root)) finish(78);
const notify = path.join(app.root,'build','server','notify-mcp.js');
if (fs.existsSync(notify)) {
  const prefix = 'mcp_servers.feishu_completion.';
  for (const [k,v] of Object.entries({command:process.execPath,args:[notify],tool_timeout_sec:60,
      'env.FEISHU_CODEX_PORT':String(app.bridgePort), 'env.FEISHU_CODEX_DATA_DIR':app.dataDir})) {
    args.push('-c',prefix+k+'='+JSON.stringify(v));
  }
}
fs.writeFileSync(keyPath,secret,{flag:'wx'});
args.push('--listen','ws://127.0.0.1:0','--ws-auth','capability-token','--ws-token-file',keyPath);
deadline = setTimeout(fail,25000);
child = spawn(cli,args,{windowsHide:true,stdio:['ignore','ignore','pipe']});
child.on('error',fail);
child.once('exit',code => { if (!closing) finish(established ? (code === 78 ? 1 : code ?? 1) : 78); });
const input = createInterface({input:process.stdin,crlfDelay:Infinity});
input.pause();
input.on('close',() => finish(0));
const errors = createInterface({input:child.stderr,crlfDelay:Infinity});
errors.on('line',line => {
  const address = line.match(/listening on:\s*(ws:\/\/127\.0\.0\.1:\d+)\s*$/);
  if (!address || socket || closing) return;
  const url = address[1];
  socket = new WebSocket(url,{headers:{Authorization:'Bearer '+secret},perMessageDeflate:false,maxPayload:128*1024*1024});
  socket.on('error',fail);
  socket.on('close',fail);
  socket.on('open',() => {
    clearTimeout(deadline);
    const record = {version:1,url,server:child.pid,proxy:process.pid,launcher:process.ppid,cli,entry:__filename};
    fs.writeFileSync(descriptor+'.tmp',JSON.stringify(record),{flag:'wx'});
    fs.renameSync(descriptor+'.tmp',descriptor);
    established = true;
    input.on('line',message => {
      if (!message.trim()) return;
      if (socket.bufferedAmount > 4194304) input.pause();
      socket.send(message,err => {
        if (err) fail();
        else if (!closing && socket.bufferedAmount < 1048576) input.resume();
      });
    });
    input.resume();
  });
  socket.on('message',message => {
    if (!process.stdout.write(message.toString()+'\n')) {
      socket.pause();
      process.stdout.once('drain',() => { if (!closing) socket.resume(); });
    }
  });
});
