import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClientAssertionCredential, DefaultAzureCredential } from '@azure/identity';
import { azureCredential, cachedAssertion, cachedFlyAssertion, flyAssertion, resetAzureCredentialForTests } from './azure-credential.js';

describe('azureCredential', () => {
  it('uses the managed identity unless Fly is selected', () => {
    expect(azureCredential({})).toBeInstanceOf(DefaultAzureCredential);
    expect(azureCredential({ AZURE_FEDERATION: 'fly', AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c' })).toBeInstanceOf(ClientAssertionCredential);
  });
  it('shares one credential per process', () => {
    resetAzureCredentialForTests();
    expect(azureCredential()).toBe(azureCredential());
  });
  it('reuses one Fly assertion and one in-flight request, and retries after a failure', async () => {
    resetAzureCredentialForTests();
    let calls = 0;
    const ok = () => { calls++; return Promise.resolve(`a.b.${calls}`); };
    const [a, b] = await Promise.all([cachedAssertion(ok, 0), cachedAssertion(ok, 1000)]);
    expect([a, b, calls]).toEqual(['a.b.1', 'a.b.1', 1]);
    expect(await cachedAssertion(ok, 5 * 60_000)).toBe('a.b.2');
    resetAzureCredentialForTests();
    await expect(cachedAssertion(() => Promise.reject(new Error('429')), 0)).rejects.toThrow('429');
    expect(await cachedAssertion(ok, 1)).toBe('a.b.3');
    // MSAL passes its own options object to the callback; it must not be taken for anything.
    resetAzureCredentialForTests();
    await cachedAssertion(ok, Date.now());
    expect(await (cachedFlyAssertion as unknown as (o: object) => Promise<string>)({ clientId: 'x', tokenEndpoint: 'y' })).toBe('a.b.4');
  });
  it('refuses a half-configured Fly identity instead of falling back', () => {
    expect(() => azureCredential({ AZURE_FEDERATION: 'fly', AZURE_CLIENT_ID: 'c' })).toThrow(/AZURE_TENANT_ID/);
  });
});

describe('flyAssertion', () => {
  let server: http.Server | undefined;
  afterEach(() => new Promise<void>((done) => { if (server) server.close(() => done()); else done(); }));
  const serve = (status: number, body: string, seen: string[] = []) => new Promise<string>((ready) => {
    const name = `fly-api-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const at = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fly-')), 'api');
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => { seen.push(`${req.method} ${req.url} ${data}`); res.statusCode = status; res.end(body); });
    }).listen(at, () => ready(at));
  });
  it('asks for a token addressed to Entra', async () => {
    const seen: string[] = [];
    expect(await flyAssertion(await serve(200, 'a.b.c\n', seen))).toBe('a.b.c');
    expect(seen).toEqual(['POST /v1/tokens/oidc {"aud":"api://AzureADTokenExchange"}']);
  });
  it('fails without repeating the response', async () => {
    await expect(flyAssertion(await serve(500, 'secret-detail'))).rejects.toThrow('Fly identity token request failed (500)');
    await expect(flyAssertion('/nonexistent/fly-api')).rejects.toThrow();
  });
});
