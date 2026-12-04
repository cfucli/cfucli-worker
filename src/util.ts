export interface Env {
  SESSION: DurableObjectNamespace;
  DIRECTORY: DurableObjectNamespace;
  RELAY: DurableObjectNamespace;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  DEV_AUTH?: string;
  // Relay quotas (prp/000M02-relay-quota-design.md); all optional, free-plan defaults in quota.ts.
  RELAY_ENABLED?: string;
  RELAY_KEY?: string; // a secret, set only on someone's own copy (cfucli relay own)
  RELAY_DAILY_UNITS?: string;
  RELAY_MONTHLY_BYTES?: string;
  RELAY_FLOOR_BYTES?: string;
  RELAY_CEILING_BYTES?: string;
}

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization",
};

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });
