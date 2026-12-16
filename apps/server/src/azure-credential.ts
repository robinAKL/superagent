import http from 'node:http';
import { ClientAssertionCredential, DefaultAzureCredential, type TokenCredential } from '@azure/identity';

/**
 * The one Azure identity of this process. No stored key or password in either case:
 * - Azure (default): the container's managed identity.
 * - Fly.io (AZURE_FEDERATION=fly): the Machine's own short-lived identity token, which Entra trusts through a
 *   federated credential on the app registration AZURE_CLIENT_ID in AZURE_TENANT_ID.
 */
export function azureCredential(env: NodeJS.ProcessEnv = process.env): TokenCredential {
  if (env.AZURE_FEDERATION !== 'fly') return new DefaultAzureCredential();
  if (!env.AZURE_TENANT_ID || !env.AZURE_CLIENT_ID) throw new Error('AZURE_FEDERATION=fly needs AZURE_TENANT_ID and AZURE_CLIENT_ID');
  return new ClientAssertionCredential(env.AZURE_TENANT_ID, env.AZURE_CLIENT_ID, () => flyAssertion());
}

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
