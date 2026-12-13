// EAS reads app.json first and passes it to this config.
module.exports = ({ config }) => {
  if (process.env.APP_VARIANT !== 'pilot') return config;
  if (process.env.EXPO_PUBLIC_BB_PILOT !== '1' ||
      process.env.EXPO_PUBLIC_CHAT_URL !== 'https://battlebuddy.middleagedman.com' ||
      process.env.EXPO_PUBLIC_DEV_URL !== process.env.EXPO_PUBLIC_CHAT_URL ||
      process.env.EXPO_PUBLIC_SUPABASE_URL !== 'https://uxtotlcocpgicstzakqm.supabase.co' ||
      !process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY?.startsWith('sb_publishable_')) {
    throw new Error('Incomplete or mixed BattleBuddy pilot environment');
  }
  return {
    ...config,
    name: 'Buddy Pilot',
    scheme: 'battlebuddy-pilot',
    ios: { ...config.ios, bundleIdentifier: 'com.strangepair.battlebuddy.pilot' },
    android: { ...config.android, package: 'com.strangepair.battlebuddy.pilot' },
    runtimeVersion: 'pilot-' + config.version,
    updates: { ...config.updates, enabled: false },
  };
};
