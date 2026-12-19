export type { CompanionBridge } from './bridge.js';

export { createCompanionWindow, companionCsp } from './window.js';
export type { CompanionServices } from './ipc.js';
export { createCompanionSecretStore } from './secrets.js';
export { bindCompanionUpdates } from './updates.js';
export type { SecretKey, SecretStore } from './secrets.js';
export { createUpdateController, UpdateController } from '../update/index.js';
export type { UpdateState, UpdateEngine, RestartResult } from '../update/index.js';
