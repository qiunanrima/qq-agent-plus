import fs from 'node:fs/promises';

// Call only after the fixture's processes, stores and requests have stopped.
// Windows can briefly retain filesystem handles; exhausted retries still fail.
export function removeTestDir(directory) {
  return fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
