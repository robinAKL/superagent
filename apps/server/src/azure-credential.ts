import http from 'node:http';
import { ClientAssertionCredential, DefaultAzureCredential, type TokenCredential } from '@azure/identity';

/**
 * The one Azure identity of this process. No stored key or password in either case:
 * - Azure (default): the container's managed identity.
 * - Fly.io (AZURE_FEDERATION=fly): the Machine's own short-lived identity token, which Entra trusts through a
 *   federated credential on the app registration AZURE_CLIENT_ID in AZURE_TENANT_ID.
 */
export function azureCredential(env: NodeJS.ProcessEnv = process.env): TokenCredential {
  // One credential per process, so its token cache is shared and startup does not fetch a token per module.
  if (env === process.env && shared) return shared;
  let credential: TokenCredential;
  if (env.AZURE_FEDERATION !== 'fly') credential = new DefaultAzureCredential();
  else {
    if (!env.AZURE_TENANT_ID || !env.AZURE_CLIENT_ID) throw new Error('AZURE_FEDERATION=fly needs AZURE_TENANT_ID and AZURE_CLIENT_ID');
    credential = new ClientAssertionCredential(env.AZURE_TENANT_ID, env.AZURE_CLIENT_ID, () => cachedFlyAssertion());
  }
  if (env === process.env) shared = credential;
  return credential;
}
let shared: TokenCredential | undefined;

/** Fly rate-limits its token endpoint: reuse one assertion for a few minutes and share an in-flight request.
 * Takes no parameters on purpose: MSAL calls the assertion callback with its own options object. */
export function cachedFlyAssertion(): Promise<string> { return cachedAssertion(flyAssertion, Date.now()); }
let assertion: { value: Promise<string>; until: number } | undefined;
export function cachedAssertion(fetch: () => Promise<string>, now: number): Promise<string> {
  if (assertion && now < assertion.until) return assertion.value;
  const value = fetch();
  assertion = { value, until: now + 4 * 60_000 };
  value.catch(() => { if (assertion?.value === value) assertion = undefined; });
  return value;
}
export function resetAzureCredentialForTests() { shared = undefined; assertion = undefined; }

/** Asks the Fly Machine API, reachable only from inside the Machine, for a token addressed to Entra. */
export function flyAssertion(socketPath = '/.fly/api'): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ aud: 'api://AzureADTokenExchange' });
    const req = http.request(
      { socketPath, path: '/v1/tokens/oidc', method: 'POST', timeout: 10_000, headers: { host: 'localhost', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          const token = text.trim();
          // Never put the response in the error: it could be a token.
          if (res.statusCode !== 200 || token.split('.').length !== 3) reject(new Error(`Fly identity token request failed (${res.statusCode})`));
          else resolve(token);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Fly identity token request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
