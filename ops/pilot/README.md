# BattleBuddy pilot database

The pilot runs separately from earlier mobile builds. The database starts with no accounts, alias mappings, or imported observations. Only an explicit, reviewed migration may link an older identity. Before upgrading an existing installation, confirm its account mappings already exist in its own user_aliases table.

## Fresh installation

Run bootstrap.sql once on an empty Supabase project with Auth and the Data API enabled. Keep automatic table grants off. The snapshot combines the app and server schemas through 024, installs vector under extensions, and confines signup triggers to a private schema. It includes the corrections for PostgreSQL enum creation and function permissions. Do not replay it on the active pilot or combine it with another schema installation.

The mobile app uses Supabase Auth. The backend verifies session tokens and must check account ownership for every private route. Anonymous and authenticated database roles have no direct table grants. The server key bypasses RLS, so keep it exclusively on the API service. Only a database administrator can change the alias map.

## Deployment checks

- Set SUPABASE_URL and SUPABASE_SERVICE_KEY on the pilot API service. Use a project-specific secret in the provider dashboard. Never include that key in the mobile build, logs, or GitHub.
- Confirm both profile and alias reads succeed at startup. A healthy HTTP endpoint alone does not verify database access.
- Before public routing, verify access checks for all personal endpoints, isolate admin routes, and test two separate accounts end to end. Keep the voice dispatch name distinct from production.
- Use a dedicated mobile profile with the pilot API URL, Supabase URL, and publishable key. Leave production builds pointed at their original environment.
