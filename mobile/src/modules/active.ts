// A single release choice for now. Switch only after a second module's
// native dashboard, coaching content and event contract have been reviewed.
export { quitSmoking as activeModule } from './quitSmoking';

export const selectedMomentsKey = (userId: string, moduleId: string) =>
  'bb_moments:' + userId + ':' + moduleId;
