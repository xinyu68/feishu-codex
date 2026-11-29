import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPowerShell } from '../desktop/windows.mjs';

const uninstall = fileURLToPath(new URL('../scripts/desktop-uninstall.ps1', import.meta.url));
const harness = fileURLToPath(new URL('./fixtures/uninstall-notify.ps1', import.meta.url));

test('installer releases only the verified notify MCP leaf after the task barrier', { skip: process.platform !== 'win32' }, async t => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-notify-uninstall-')));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const installDir = path.join(temp, '飞书 Codex');
  const bundledNode = path.join(installDir, 'resources', 'node', 'node.exe');
  const script = path.join(installDir, 'resources', 'product', 'build', 'server', 'notify-mcp.js');
  const otherNode = path.join(temp, 'another', 'resources', 'node', 'node.exe');
  const otherScript = path.join(temp, 'another', 'resources', 'product', 'build', 'server', 'notify-mcp.js');
  const command = (exe, arg) => `"${exe}" "${arg}"`;
  const row = (ProcessId, ParentProcessId, ExecutablePath, CommandLine) => ({
    ProcessId, ParentProcessId, ExecutablePath, Name: path.basename(ExecutablePath), CommandLine,
    CreationDate: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ProcessId)).toISOString(),
  });
  const gateway = row(8200, 0, path.join(temp, 'hermes', 'python.exe'), 'python.exe gateway');
  const helper = row(8242, 8200, bundledNode, command(bundledNode, script));
  const independent = row(8201, 8200, otherNode, command(otherNode, otherScript));
  const unknown = row(8245, 8200, path.join(installDir, 'resources', 'unknown.exe'), 'unknown.exe private-fixture-argument');
  const child = row(8244, 8242, path.join(temp, 'external', 'child.exe'), 'child.exe');
  const conhost = row(8247, 8242, path.join(process.env.SystemRoot, 'System32', 'conhost.exe'), 'conhost.exe 0xffffffff -ForceV1');
  const grandchild = row(8248, 8247, child.ExecutablePath, child.CommandLine);
  const host = row(8300, 0, path.join(temp, 'host.exe'), 'host.exe');
  const cases = [
    { name: 'valid', passes: 2, killed: [8242], codes: [0, 0] },
    { name: 'two-valid-leaves', extra: [{ ...helper, ProcessId: 8246 }], killed: [8242, 8246], codes: [0] },
    { name: 'mixed', extra: [unknown], blocker: unknown },
    { name: 'non-leaf', extra: [child] },
    { name: 'system-conhost', extra: [conhost], killed: [8242], codes: [0] },
    { name: 'foreign-conhost', extra: [{ ...conhost, ExecutablePath: path.join(temp, 'conhost.exe') }] },
    { name: 'conhost-without-path', extra: [{ ...conhost, ExecutablePath: null }] },
    { name: 'conhost-name-mismatch', extra: [{ ...conhost, Name: 'other.exe' }] },
    { name: 'conhost-without-start', extra: [{ ...conhost, CreationDate: null }] },
    { name: 'conhost-older-than-node', extra: [{ ...conhost, CreationDate: gateway.CreationDate }] },
    { name: 'conhost-with-child', extra: [conhost, grandchild] },
    { name: 'conhost-and-other-child', extra: [conhost, child] },
    { name: 'pid-reused', change: 'start' },
    { name: 'command-changed', change: 'command' },
    { name: 'appeared-child', change: 'child' },
    { name: 'mismatched-handle-image', handleMismatch: 'path' },
    { name: 'mismatched-handle-start', handleMismatch: 'start' },
    { name: 'respawned', respawn: true, killed: [8242], blocker: { ProcessId: 8243, Name: 'node.exe' } },
    { name: 'busy', busy: true, extra: [host] },
    { name: 'wrong-image', override: { ExecutablePath: unknown.ExecutablePath, Name: unknown.Name } },
    { name: 'no-command-line', override: { CommandLine: null } },
    ...Object.entries({
      'foreign-argv0': command(otherNode, script),
      'foreign-script': command(bundledNode, otherScript),
      'node-option': `"${bundledNode}" --inspect "${script}"`,
      'extra-argument': `${helper.CommandLine} private-fixture-argument`,
      'empty-extra-argument': `${helper.CommandLine} ""`,
      'script-prefix': command(bundledNode, path.join(path.dirname(script), 'other-notify-mcp.js')),
      'script-suffix': command(bundledNode, script + '.bak'),
      'relative-script': command(bundledNode, 'build\\server\\notify-mcp.js'),
    }).map(([name, CommandLine]) => ({ name, override: { CommandLine } })),
  ];
  await fs.writeFile(path.join(temp, 'cases.json'), JSON.stringify(cases.map(c => ({
    ...c, installDir, passes: c.passes || 1, rows: [gateway, independent, { ...helper, ...c.override }, ...(c.extra || [])],
  }))));
  const results = JSON.parse(await runPowerShell(harness, ['-UninstallScript', uninstall, '-FixtureDir', temp]));
  assert.equal(results.length, cases.length);
  for (const [index, c] of cases.entries()) {
    await t.test(c.name, () => {
      const report = results[index];
      assert.equal(report.name, c.name);
      assert.deepEqual(report.codes, c.codes || [1], report.log);
      assert.deepEqual(report.killed.sort((a, b) => a - b), c.killed || [], report.log);
      for (const external of [gateway, independent, ...(c.extra || [])]) {
        assert.equal(report.survivors.includes(external.ProcessId), !c.killed?.includes(external.ProcessId), report.log);
      }
      assert.equal(report.controlCalls, c.busy ? 1 : 0);
      if (!c.codes && !c.busy) {
        const blocker = c.blocker || { ...helper, ...c.override };
        assert.ok(report.log.includes(String(blocker.ProcessId)), report.log);
        assert.ok(report.log.includes(blocker.Name), report.log);
      }
      assert.ok(!report.log.includes('private-fixture-argument'), report.log);
      assert.ok(!report.log.includes(script), report.log);
    });
  }
});
