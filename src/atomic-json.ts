import fs from 'node:fs';

/** Keep the old file intact while a Windows reader temporarily prevents replacement. */
export function writeJson(file: string, value: unknown): void {
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
        try { fs.unlinkSync(temporary); } catch { /* Report the original failure. */ }
        throw error;
      }
      // Store writes are synchronous. Bound the total wait to 155 ms.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
    }
  }
}
