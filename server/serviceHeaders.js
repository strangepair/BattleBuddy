// Supabase secret keys are opaque. Only legacy service-role JWTs use Bearer.
export function serviceHeaders(key) {
  if (typeof key !== 'string' || !key || key.startsWith('sb_publishable_')) {
    throw new Error('A server-side Supabase key is required');
  }
  const headers = { apikey: key };
  if (key.split('.').length === 3 && !key.startsWith('sb_secret_')) {
    headers.Authorization = 'Bearer ' + key;
  }
  return headers;
}
