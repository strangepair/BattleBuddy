# Buddy Pilot on iPhone

This build uses the pilot Supabase project and https://battlebuddy.middleagedman.com. Keep the legacy release profiles unchanged. The pilot uses its own bundle identifier, URL scheme and local storage. Over-the-air updates are disabled for this variant.

## Connect the private API

1. Keep the Railway API service private. Select the server root and Dockerfile.pilot. Set BB_PILOT_HOST to battlebuddy.middleagedman.com and BB_PILOT_EMAIL to the invited account. SUPABASE_URL, SUPABASE_SERVICE_KEY and BB_CLIENT_TOKEN are server settings.
2. Create a remotely managed Cloudflare Tunnel for this pilot. Set BB_TUNNEL_TOKEN in the API service only. The shipped connector reads it on startup. Check for the tunnel registration message before adding a route.
3. Check for any existing DNS record before publishing. If the name is already serving traffic, stop and coordinate the switch. In the tunnel's Routes tab, choose Published application and route the hostname to HTTP on 127.0.0.1:3334. Leave the path blank and preserve the original Host header. Port 3333 is reserved for private services. Keep caching off for this hostname.
4. Confirm /health returns 200 and an unsigned /logs request returns 401. The admin console and internal agent routes should return 404 through the gateway. Remove the published route to take the pilot offline.
5. Only the pilot database uses the restrict_private_pilot_signup migration. Its private membership table and BB_PILOT_EMAIL must agree. In Supabase Auth add battlebuddy-pilot://reset-password to the redirect allowlist. Verify the email confirmation landing page and a password recovery link on the target phone.

## Build and test

From the mobile directory on the pilot branch, use the Expo project linked in app.json. Register the iPhone with EAS if needed. Run `eas build --platform ios --profile pilot` using an Apple developer account authorized to provision com.strangepair.battlebuddy.pilot. Confirm the provisioning profile includes the pilot phone. Do not submit this build to the App Store.

On the phone, open Buddy Pilot, register with the invited address and confirm the email. Check that no profile was imported. Try one text conversation, a voice round trip and a break rating. Review Insights and make sure only explicitly shared feedback appears in Innovation. Verify the current release still opens independently.
