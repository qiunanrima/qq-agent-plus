export function memoryError(code) {
  // No user text, query, provider errors or credentials in exception messages.
  return Object.assign(new Error(`memory-v2: ${code}`), { code, httpStatus: code === 'CONFLICT' || code === 'STALE_EPOCH' ? 409 : 400 });
}
