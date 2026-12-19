import assert from 'node:assert/strict';
import test from 'node:test';
import { HostConnection } from '../desktop/host-connection.mjs';

const ready = { state: 'ready', runtime: { state: 'ready' }, relay: { state: 'ready' }, bridge: { state: 'ready' } };

function fixture() {
  const f = { at: 0, task: 'running', starts: 0, probes: 0, retries: [], live: null };
  f.host = new HostConnection({
    now: () => f.at,
    start: async () => { f.starts++; if (f.startError) throw f.startError; },
    taskState: async () => { f.probes++; return f.task; },
    readStatus: async () => {
      if (!f.live) throw Error('stale control file');
      return f.live;
    },
    retry: async connection => {
      f.retries.push(connection.saved);
      if (f.controlError) throw f.controlError;
      return ready;
    },
  });
  return f;
}

test('a running task can register its first endpoint late and connect without a click or relaunch', async () => {
  const f = fixture();
  for (const at of [0, 14_500, 16_000, 20_000, 72_000, 89_999]) {
    f.at = at;
    assert.equal((await f.host.poll()).hostConnecting, true);
  }
  for (const at of [90_000, 121_000]) {
    f.at = at;
    const status = await f.host.poll();
    assert.equal(status.state, 'error');
    assert.equal(status.canWrite, false);
    assert.match(status.reason, /长时间未响应/);
  }
  f.live = { saved: { pid: 2 }, status: ready };
  assert.equal(await f.host.poll(), ready);
  assert.equal(f.starts, 1);
  assert.equal(f.probes, 3);
  assert.equal(f.retries.length, 0);
});

test('a stopped task can be recovered by Windows even after the shell offered a manual retry', async () => {
  const f = fixture();
  await f.host.poll();
  f.at = 22_000; f.task = 'stopped';
  assert.equal((await f.host.poll()).state, 'error');
  f.at += 60_000;
  f.live = { saved: { pid: 9 }, status: ready };
  assert.equal(await f.host.poll(), ready);
  assert.equal(f.starts, 1);
});

test('one manual retry waits across polls, coalesces clicks and uses the newly verified control record', async () => {
  const f = fixture();
  await f.host.poll(); f.at = 16_000; f.task = 'stopped';
  await f.host.poll();
  f.host.requestRetry(); f.host.requestRetry();
  assert.equal((await f.host.poll()).state, 'starting');
  assert.equal(f.host.retryPending, true);
  f.task = 'running'; f.at += 20_000;
  await f.host.poll();
  assert.deepEqual(f.retries, []);
  f.live = { saved: { pid: 97 }, status: { state: 'paused', runtime: { state: 'blocked' } } };
  assert.equal(await f.host.poll(), ready);
  assert.equal(f.host.retryPending, false);
  await f.host.poll();
  assert.equal(f.starts, 2);
  assert.deepEqual(f.retries, [f.live.saved]);
});

test('retry with an already healthy host does not run another recovery tick', async () => {
  const f = fixture();
  f.host.requestRetry();
  f.live = { saved: { pid: 9 }, status: ready };
  assert.equal(await f.host.poll(), ready);
  assert.equal(f.host.retryPending, false);
  assert.deepEqual(f.retries, []);
});

test('an unconfirmed task eventually offers retry and a failed control request is never replayed', async () => {
  const f = fixture();
  await f.host.poll(); f.at = 16_000; f.task = 'unknown';
  assert.equal((await f.host.poll()).state, 'starting');
  f.at = 95_000;
  assert.equal((await f.host.poll()).state, 'error');
  f.host.requestRetry(); f.live = { saved: { pid: 12 }, status: { state: 'paused' } };
  f.controlError = Error('network interrupted');
  assert.equal((await f.host.poll()).actionError, 'network interrupted');
  await f.host.poll();
  assert.equal(f.retries.length, 1);
  assert.equal(f.host.retryPending, false);
});

test('a failed Windows launch reports the reason and relaunches only on explicit retry', async () => {
  const f = fixture();
  f.startError = Error('task disabled');
  assert.equal((await f.host.poll()).reason, 'task disabled');
  await f.host.poll();
  assert.equal(f.starts, 1);
  f.host.requestRetry(); f.startError = null;
  assert.equal((await f.host.poll()).state, 'starting');
  assert.equal(f.starts, 2);
});
