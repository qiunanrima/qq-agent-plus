/** Stop accepting HTTP traffic, closing idle connections immediately and active ones after two seconds. */
export function closeHttpServer(server) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      done();
    }, 2000);
    server.close(done);
    server.closeIdleConnections?.();
  });
}
