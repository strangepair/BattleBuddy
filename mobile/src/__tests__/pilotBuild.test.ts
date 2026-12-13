import eas from '../../eas.json';

test('the internal iPhone pilot uses valid EAS environment values and user sign-in', () => {
  const pilot = eas.build.pilot;
  expect(pilot.distribution).toBe('internal');
  expect(pilot.environment).toBe('preview');
  expect(pilot.ios.simulator).toBe(false);
  expect(pilot.env.EXPO_PUBLIC_BB_PILOT).toBe('1');
  expect(pilot.env).not.toHaveProperty('EXPO_PUBLIC_BB_CLIENT_TOKEN');
  for (const value of Object.values(pilot.env)) {
    expect(value.trim().length).toBeGreaterThan(0);
  }
});
