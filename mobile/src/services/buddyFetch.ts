// Existing releases keep their original request headers. Only the isolated
// pilot replaces legacy app credentials with a signed-in user's access token.
export async function buddyFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (process.env.EXPO_PUBLIC_BB_PILOT !== '1') return fetch(url, init);
  if (new URL(url).origin !== 'https://battlebuddy.middleagedman.com') throw new Error('Unexpected pilot origin');
  const { getAuthToken } = await import('./supabase');
  const token = await getAuthToken();
  if (!token) throw new Error('Sign in to use Buddy Pilot.');
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + token);
  return fetch(url, { ...init, headers, redirect: 'error' });
}
