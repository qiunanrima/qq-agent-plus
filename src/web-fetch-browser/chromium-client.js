import http from 'node:http';
import { isAbsolute } from 'node:path';

export async function renderChromiumDocument(url, { socketPath, signal, steps, owner, resume, requestImpl = http.request }) {
  if (!isAbsolute(socketPath)) throw new Error('Chromium socket must be an absolute path');
  return new Promise((resolve, reject) => {
    const request = requestImpl({ socketPath, path: steps ? '/browse' : '/render', method: 'POST', signal }, async (response) => {
      let body = '';
      try {
        response.setEncoding('utf8');
        for await (const chunk of response) {
          body += chunk;
          if (body.length > (steps ? 150_000 : 20_001)) throw new Error('Chromium response exceeds the text limit');
        }
        if (response.statusCode !== 200) {
          const detail = body.trim().slice(0, 240);
          throw new Error(`Chromium request failed (HTTP ${response.statusCode})${detail ? `: ${detail}` : ''}`);
        }
        resolve(steps ? JSON.parse(body) : body);
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(steps ? JSON.stringify({ url, steps, owner, resume }) : url);
  });
}
