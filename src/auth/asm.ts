import { Request, Response } from 'express';
import { getOAuthBaseUrl, getKeyId } from './jwt.js';
import { emaEnabled, ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT } from './ema.js';

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
  jwks_uri: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  scopes_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  client_id_metadata_document_supported: boolean;
  subject_types_supported?: string[];
  authorization_grant_profiles_supported?: string[];
}

export function getAuthorizationServerMetadata(): AuthorizationServerMetadata {
  const baseUrl = getOAuthBaseUrl();

  // Advertise only what is actually implemented and honored. Previously this
  // announced `openid` scope and `id_token` signing algs that are never issued,
  // which invites clients to attempt an OIDC flow this server does not support.
  //
  // Claude auto-connect (ema.ts): Claude shows the Auto-connect setup only to
  // a server that lists the JWT bearer grant here; the profile is how the MCP
  // extension's clients find ID-JAG support (draft §7.2).
  const ema = emaEnabled();
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    revocation_endpoint: `${baseUrl}/oauth/revoke`,
    jwks_uri: `${baseUrl}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    grant_types_supported: ema
      ? ['authorization_code', 'refresh_token', JWT_BEARER_GRANT]
      : ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['generect:api'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    client_id_metadata_document_supported: process.env.MCP_ENABLE_CIMD !== 'false',
    subject_types_supported: ['public'],
    ...(ema ? { authorization_grant_profiles_supported: [ID_JAG_GRANT_PROFILE] } : {}),
  };
}

export function handleAuthorizationServerMetadata(req: Request, res: Response): void {
  const metadata = getAuthorizationServerMetadata();
  res.json(metadata);
}

export interface JwksResponse {
  keys: Array<{
    kty: string;
    kid: string;
    use: string;
    alg: string;
    n?: string;
    e?: string;
    k?: string;
  }>;
}

// A JWKS is public, so it may only carry public keys. Production signs access
// tokens with a shared HS256 secret: there is no public half, and the only thing
// we could publish is a `{"kty":"oct"}` stub with no key material. That stub
// helped no client (access tokens are opaque to MCP clients; only this server
// verifies them) and it is the first thing an OAuth reviewer of a catalog flags
// (C2, Claude directory review, 2026-12). Symmetric keys therefore never appear
// here; the asymmetric dev fallback still publishes its public key.
export function publishableJwks(jwk: Record<string, unknown> | null | undefined): JwksResponse {
  if (!jwk || jwk.kty === 'oct' || 'd' in jwk || 'k' in jwk) return { keys: [] };
  return { keys: [{ ...(jwk as JwksResponse['keys'][number]), use: 'sig' }] };
}

export async function handleJwks(req: Request, res: Response): Promise<void> {
  const { getPublicKeyJwk } = await import('./jwt.js');
  res.json(publishableJwks(await getPublicKeyJwk()));
}
