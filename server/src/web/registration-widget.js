import '/account/register/assets/altcha.js';

globalThis.$altcha.algorithms.set('PBKDF2/SHA-256', () => new globalThis.Worker('/account/register/assets/worker.js'));
