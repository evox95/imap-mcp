import express, { type RequestHandler } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { bearerAuth, originValidation } from '../../src/http.js';

const servers: ReturnType<ReturnType<typeof express>['listen']>[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

async function requestThrough(middleware: RequestHandler, headers?: Record<string, string>) {
  const app = express();
  app.use(middleware);
  app.get('/', (_req, res) => res.status(200).send('ok'));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return fetch(`http://127.0.0.1:${address.port}/`, { headers });
}

describe('bearerAuth', () => {
  const token = 'secret-token-value';

  it('rejects a request without Authorization and advertises Bearer authentication', async () => {
    const response = await requestThrough(bearerAuth(token));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });

  it.each(['Bearer incorrect', `Bearer ${token}extra`])(
    'rejects an incorrect credential: %s',
    async (value) => {
      const response = await requestThrough(bearerAuth(token), { Authorization: value });
      expect(response.status).toBe(401);
    },
  );

  it.each([`Bearer ${token}`, `bearer ${token}`])('accepts %s', async (value) => {
    const response = await requestThrough(bearerAuth(token), { Authorization: value });
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('ok');
  });
});

describe('originValidation', () => {
  it('allows requests without an Origin header', async () => {
    expect((await requestThrough(originValidation(['https://allowed.example']))).status).toBe(200);
  });

  it('allows configured origins case-insensitively', async () => {
    expect(
      (
        await requestThrough(originValidation(['https://allowed.example']), {
          Origin: 'https://ALLOWED.example',
        })
      ).status,
    ).toBe(200);
  });

  it.each(['https://other.example', 'null'])('rejects origin %s', async (origin) => {
    expect(
      (await requestThrough(originValidation(['https://allowed.example']), { Origin: origin })).status,
    ).toBe(403);
  });
});
