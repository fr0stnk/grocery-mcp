import { createHash } from 'node:crypto';
import { routeError } from './store-routing-contract.js';

export const SHUFERSAL = 'shufersal';
export const LOGIN_VERSION = 1;
export const PERMIT_MS = 5 * 60_000;
export const LOGIN_OPERATIONS = { begin: 'shufersal_login_begin', status: 'shufersal_login_status', disconnect: 'shufersal_login_disconnect',
  authorize: 'shufersal_login_authorize' };
export const LOGIN_OUTCOMES = new Set(['pending', 'running', 'connected', 'rejected', 'verification_failed', 'unknown', 'expired', 'disconnected']);
export const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const validHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const validGeneration = value => Number.isSafeInteger(value) && value > 0;
export const proofHash = (purpose, value) => createHash('sha256').update(`${purpose}\0${value}`).digest('hex');
export const personalShufersalEnabled = env => env.GROCERY_PERSONAL_SHUFERSAL === '1';

export function requireLoginVersion(value, id) {
  if (value !== LOGIN_VERSION) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
}
