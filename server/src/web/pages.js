import { accountDetailPath, firstConnectionStatus, STATUS as ACCOUNT_STATUS } from '../store-account-status.js';
import { personalAccountStyles } from './personal-account-styles.js';

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const STORE_NAMES = { shufersal: 'Shufersal', 'rami-levy': 'Rami Levy' };
const STATUS = {
  environment: ['From the server settings', 'neutral', 'The login comes from the server\'s .env file. Connect it here to manage it from this page.'],
  connected: ['Connected', 'good', null],
  expiring: ['Expires soon', 'warn', 'Reconnect before it expires.'],
  expired: ['Expired', 'bad', 'Connect again to keep using this store.'],
  error: ['Needs attention', 'bad', null],
  disconnected: ['Not connected', 'neutral', null],
};

const field = (name, label, value, { type = 'text', required = false, autocomplete = 'off', wide = false, dir } = {}) => `
  <label class="field${wide ? ' wide' : ''}"><span>${esc(label)}${required ? '' : ' <em>optional</em>'}</span>
    <input id="${name}" name="${name}" type="${type}" value="${esc(value)}"${required ? ' required' : ''} autocomplete="${autocomplete}" dir="${dir ?? 'auto'}"></label>`;

const form = (action, csrf, body, button, className = '') => `
  <form${className ? ` class="${className}"` : ''} method="post" action="/account/${action}">
    <input type="hidden" name="csrf" value="${esc(csrf(action))}">
    ${body}
    <div class="actions"><button type="submit">${esc(button)}</button></div>
  </form>`;

function storeCard(a, csrf) {
  const [label, tone, hint] = STATUS[a.shown] ?? [a.shown, 'neutral', null];
  const expiry = a.expires_at ? `<span class="meta">Login valid until ${esc(a.expires_at.slice(0, 10))}</span>` : '';
  const checked = a.last_verified_at ? `<span class="meta">Last checked ${esc(a.last_verified_at.slice(0, 16).replace('T', ' '))} UTC</span>` : '';
  const error = a.last_error ? `<p class="error-text">${esc(a.last_error)}</p>` : '';
  const connect =
    a.store === 'rami-levy'
      ? `<details${['expired', 'expiring', 'disconnected', 'environment'].includes(a.shown) ? ' open' : ''}><summary>${a.shown === 'connected' ? 'Replace the login' : 'Connect Rami Levy'}</summary>
          <ol class="steps"><li>Log in at rami-levy.co.il in your browser.</li><li>Open DevTools → Network → Fetch/XHR and reload.</li><li>Right-click a request such as <code>cart</code> → Copy → Copy as cURL.</li><li>Paste it below. Only the login tokens are kept, encrypted.</li></ol>
          ${form('connect-rami-levy', csrf, '<label class="field wide"><span>Copied request</span><textarea id="curl" name="curl" rows="5" required spellcheck="false" autocomplete="off" placeholder="curl \'https://www.rami-levy.co.il/api/v2/cart\' …"></textarea></label>', 'Connect Rami Levy')}
        </details>`
      : `<details${['expired', 'expiring', 'disconnected', 'environment', 'error'].includes(a.shown) ? ' open' : ''}><summary>${a.shown === 'connected' ? 'Log in again' : 'Connect Shufersal'}</summary>
          <p class="hint">The password is used once to log in and is not stored; only the session is kept, encrypted. When it expires, log in here again.</p>
          ${form('connect-shufersal', csrf, `<div class="grid">
            <label class="field"><span>Email or ID number</span><input id="shufersal-username" name="username" type="text" required autocomplete="username" dir="ltr"></label>
            <label class="field"><span>Password</span><input id="shufersal-password" name="password" type="password" required autocomplete="current-password" dir="ltr"></label></div>`, 'Connect Shufersal')}
        </details>`;
  const disconnect = a.role === 'owner' && ['connected', 'expiring', 'expired', 'error'].includes(a.shown)
    ? form('disconnect', csrf, `<input type="hidden" name="account" value="${esc(a.id)}">`, 'Disconnect and delete the login')
    : '';
  return `<article class="store">
    <header><h3>${esc(STORE_NAMES[a.store] ?? a.store)}</h3><span class="pill ${tone}">${esc(label)}</span></header>
    <div class="meta-row">${expiry}${checked}<span class="meta">Your role: ${esc(a.role)}</span></div>
    ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}${error}${connect}${disconnect}
  </article>`;
}

function accountPage(content, styles = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Grocery account</title>
<style>
:root{--bg:#f5f6f2;--surface:#fff;--ink:#1d2420;--muted:#5d6862;--line:#d8ddd7;--accent:#1f7a5a;--good:#1f7a5a;--good-bg:#e2f1e9;--warn:#9a5a12;--warn-bg:#f8ecdc;--bad:#a3322a;--bad-bg:#f8e3e0;--neutral-bg:#eceee9;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#121714;--surface:#1a211d;--ink:#e6ece8;--muted:#9aa8a0;--line:#2d3732;--accent:#5cc39a;--good:#5cc39a;--good-bg:#1d3329;--warn:#e3a35c;--warn-bg:#33281b;--bad:#ef8a80;--bad-bg:#3a201d;--neutral-bg:#232b27;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:2rem 16px 4rem;display:grid;gap:1.5rem}
h1{font-size:1.6rem;margin:0}h2{font-size:1.15rem;margin:0 0 .75rem}h3{font-size:1rem;margin:0}
section,.store{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:1.1rem 1.2rem}
.lede,.meta,.hint{color:var(--muted)}.meta{font-size:.85rem}.lede{margin:.25rem 0 0}
form{display:grid;gap:.75rem}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:.75rem}
.field{display:grid;gap:.25rem}.field.wide{grid-column:1/-1}.field span{font-size:.85rem;color:var(--muted)}.field em{font-style:normal;opacity:.75}
input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:7px;padding:.5rem .6rem;width:100%}
textarea{font-family:ui-monospace,Menlo,monospace;font-size:.8rem}
input:focus,select:focus,textarea:focus,button:focus,summary:focus{outline:2px solid var(--accent);outline-offset:2px}
.actions{display:flex;justify-content:flex-end}button,.button{font:inherit;font-weight:600;border:0;border-radius:7px;padding:.5rem 1rem;background:var(--accent);color:var(--surface);cursor:pointer}.button{display:inline-block;text-decoration:none}
.store{display:grid;gap:.6rem}.store header{display:flex;justify-content:space-between;align-items:center;gap:1rem}
.meta-row{display:flex;flex-wrap:wrap;gap:.25rem 1rem}
.pill{font-size:.78rem;font-weight:600;padding:.15rem .55rem;border-radius:999px}.good{background:var(--good-bg);color:var(--good)}.warn{background:var(--warn-bg);color:var(--warn)}.bad{background:var(--bad-bg);color:var(--bad)}.neutral{background:var(--neutral-bg);color:var(--muted)}
.flash{padding:.7rem 1rem;border-radius:8px;font-weight:500}.flash.ok{background:var(--good-bg);color:var(--good)}.flash.err{background:var(--bad-bg);color:var(--bad)}
.error-text{color:var(--bad);margin:0}.steps{margin:.5rem 0;padding-left:1.2rem;color:var(--muted);font-size:.9rem}summary{cursor:pointer;font-weight:600}
code{font-family:ui-monospace,Menlo,monospace;font-size:.85em;background:var(--neutral-bg);padding:.05em .3em;border-radius:4px}
.stores{display:grid;gap:.75rem}
${styles}</style></head><body><main>
${content}
</main></body></html>`;
}

export function renderSignIn(publicRegistration = false, enrollmentEnabled = false) {
  return accountPage(`<header><h1>Grocery account</h1></header>
<section><p>${publicRegistration ? 'Use your Pocket ID passkey to sign in.' : 'Sign in with the email on your invitation.'}</p>
<a class="button" href="/account/login">Sign in</a>
${enrollmentEnabled ? '<p><a href="/account/register">Create an account</a></p>' : ''}</section>`);
}

const shufersalNotices = {
  pending: 'Finish signing in using the form you opened.',
  running: 'Checking the new Shufersal login. Reload to see the result.',
  rejected: 'Shufersal declined this login.',
  verification_failed: 'The new login could not be verified by reading Shufersal.',
  unknown: 'The latest sign-in result is unavailable. Check again shortly.',
  expired: 'The sign-in form expired. Open a new one to try again.',
  disconnect_pending: 'Disconnect is pending. Shufersal requests are paused for this account.',
  unavailable: 'Store sign-in is unavailable for this account.',
};

function personalShufersalControls(connection, csrf, healthy = false) {
  const { storeAccountId, connected, outcome, expiresAt } = connection;
  const hidden = storeAccountId ? `<input type="hidden" name="store_account_id" value="${esc(storeAccountId)}">` : '';
  const canDisconnect = storeAccountId && (connected || expiresAt || ['pending', 'running', 'unknown', 'disconnect_pending'].includes(outcome));
  return `${shufersalNotices[outcome] ? `<p class="hint" role="status">${esc(shufersalNotices[outcome])}</p>` : ''}
<div class="store-controls">${outcome === 'unavailable' ? '' : form('connect-shufersal', csrf, hidden, connected ? 'Log in again' : 'Connect Shufersal', healthy ? 'secondary' : '')}
${canDisconnect ? form('disconnect-shufersal', csrf, hidden, 'Disconnect Shufersal', 'secondary') : ''}</div>`;
}

export function renderShufersalConnect(csrf) {
  return accountPage(`<header><h1>Connect Shufersal</h1></header><section>
<p>Connect your Shufersal account to use it in Grocery.</p>
${form('connect-first-shufersal', csrf, '', 'Continue to Shufersal sign-in')}
<p><a href="/account">Back to account</a></p></section>`);
}

export function renderShufersalCredentials({ storeAccountId, attempt, action }) {
  return accountPage(`<header><h1>Connect Shufersal</h1></header><section>
<p class="hint">Grocery uses these details once to sign in to your Shufersal account.</p>
<form method="post" action="${esc(action)}">
<input type="hidden" name="store_account_id" value="${esc(storeAccountId)}">
<input type="hidden" name="attempt" value="${esc(attempt)}">
${field('username', 'Shufersal email or ID number', '', { required: true, autocomplete: 'username', dir: 'ltr' })}
${field('password', 'Shufersal password', '', { type: 'password', required: true, autocomplete: 'current-password', dir: 'ltr' })}
<div class="actions"><button type="submit">Verify login</button></div></form><p><a href="/account">Back to account</a></p></section>`);
}

export function renderStoreAccountDetail({ account, status, canReconnect, csrf }) {
  const { id, store, role } = account;
  const label = STORE_NAMES[store];
  const action = status.action?.type;
  const descriptions = {
    contact_owner: 'Ask the store account owner to sign in to this store again.',
    owner_login: 'Use your existing owner account page to renew this store login.',
  };
  const connect = canReconnect && status.code !== ACCOUNT_STATUS.unavailable ?
    form('connect-shufersal', csrf, `<input type="hidden" name="store_account_id" value="${esc(id)}">`, 'Log in to Shufersal again') : '';
  return accountPage(`<header><h1>${esc(label)} connection</h1><p><a href="/account">Back to account</a></p></header>
<section class="store"><header><h2>Store account</h2><span class="pill neutral">${esc(role)}</span></header>
<code>${esc(id)}</code><p role="status" data-status-code="${esc(status.code)}">${esc(status.message)}</p>
${status.expiresAt ? `<p class="meta">Login expiry <time datetime="${esc(status.expiresAt)}">${esc(status.expiresAt.replace('T', ' ').slice(0, 16))} UTC</time></p>` : ''}
${descriptions[action] ? `<p class="hint">${esc(descriptions[action])}</p>` : ''}
${action === 'retry' ? `<p><a href="${esc(accountDetailPath(id))}">Check again</a></p>` : ''}${connect}</section>`);
}

function statusPill(status) {
  const labels = {
    [ACCOUNT_STATUS.connected]: status.loggedIn === true ? ['Connected', 'good'] : ['Saved connection', 'neutral'],
    [ACCOUNT_STATUS.expiring]: ['Expires soon', 'warn'],
    [ACCOUNT_STATUS.reconnect]: status.reason === 'missing' ? ['Not connected', 'neutral'] :
      status.reason === 'expired' ? ['Expired', 'bad'] : ['Sign-in required', 'bad'],
    [ACCOUNT_STATUS.unavailable]: ['Status unavailable', 'warn'],
  };
  const [label, tone] = labels[status.code];
  return `<span class="pill ${tone}" data-status-code="${esc(status.code)}">${label}</span>`;
}

function personalStoreCard(account, csrf, connection, showLabel) {
  const { id, label, role, selected, managesAccess, canShare, members, status } = account;
  const hidden = `<input type="hidden" name="store_account_id" value="${esc(id)}">`;
  const grant = canShare ? form('grant-store-access', csrf, `${hidden}<div class="grid">
<label class="field wide"><span>Recipient’s Grocery sign-in email</span><input type="email" name="recipient_email" maxlength="120" required></label>
<label class="field wide"><span>Role</span><select name="role" required><option value="viewer">Viewer · read</option><option value="shopper">Shopper · read and change cart</option></select></label></div>`, 'Save access') :
    '<p class="hint">Connect this store account before sharing it.</p>';
  const access = managesAccess ? `<details><summary>Manage access</summary><div class="stores">
${members.map(member => `<div class="member"><p><bdi>${esc(member.email || 'Grocery profile')}</bdi> · ${esc(member.role)}</p>
${form('revoke-store-access', csrf, `${hidden}<input type="hidden" name="recipient_user_id" value="${esc(member.userId)}">`, 'Revoke access', 'secondary')}</div>`).join('')}
${grant}</div></details>` : '';
  const guidance = status.action?.type === 'contact_owner' ? 'Ask the store account owner to sign in again.' : status.message;
  return `<div class="account-entry" data-account-id="${esc(id)}">
${showLabel ? `<h4 dir="auto">${esc(label || id)}</h4>` : ''}
<div class="entry-meta">${statusPill(status)}<span>Your role <b>${esc(role)}</b></span>${selected ? '<b>Default for Grocery</b>' : ''}</div>
${status.code === ACCOUNT_STATUS.connected ? '' : `<p class="hint">${esc(guidance)}</p>`}
${status.expiresAt ? `<p class="meta">Login expiry <time datetime="${esc(status.expiresAt)}">${esc(status.expiresAt.slice(0, 10))}</time></p>` : ''}
<a class="account-detail-link" href="${esc(accountDetailPath(id))}">View connection</a>
${selected ? '' : form('select-store-account', csrf, hidden, 'Use by default', 'secondary')}${connection ? personalShufersalControls(connection, csrf, status.code === ACCOUNT_STATUS.connected) : ''}${access}</div>`;
}

function personalStores(personal, csrf, flash) {
  const { accounts, revoked } = personal.storeAccess ?? { accounts: [], revoked: [] };
  const { shufersal } = personal;
  return `<section class="account-section" aria-labelledby="stores-title"><h2 id="stores-title" class="section-title">Store accounts</h2>
${flashMessage(flash)}${accounts.length ? '' : '<p class="section-intro">You don’t have access to any store accounts yet.</p>'}
<div class="store-grid">${Object.entries(STORE_NAMES).map(([store, name]) => {
    const group = accounts.filter(account => account.store === store);
    const connection = store === 'shufersal' ? shufersal : null;
    const listed = group.some(account => account.id === connection?.storeAccountId);
    const separateConnection = connection && !listed;
    const unavailable = connection?.outcome === 'unavailable';
    const notice = revoked.includes(store) ? `<p class="hint" role="status">Access to the selected ${name} account ended.${group.length ? ' Select an available account to continue.' : ''}</p>` : '';
    const empty = !group.length ? `<p><span class="pill ${unavailable ? 'warn' : 'neutral'}">${unavailable ? 'Status unavailable' : 'Not connected'}</span></p>${!separateConnection ?
      `<p class="hint">${store === 'rami-levy' && personal.ramiUnavailable ? esc(firstConnectionStatus(store).message) : 'Ask a store account owner to share access.'}</p>` : ''}` : '';
    return `<article class="store-group"><h3>${name}</h3>${notice}${empty}${group.map(account => personalStoreCard(account, csrf,
      account.managesAccess && connection?.storeAccountId === account.id ? connection : null, Boolean(account.label) || group.length > 1)).join('')}
${separateConnection ? `${group.length && !connection.storeAccountId && !unavailable ? '<p class="hint">Connect your own Shufersal account.</p>' : ''}${personalShufersalControls(connection, csrf)}` : ''}</article>`;
  }).join('')}</div></section>`;
}

const flashMessage = flash => flash ? `<p class="flash ${flash.ok ? 'ok' : 'err'}" role="${flash.ok ? 'status' : 'alert'}">${esc(flash.message)}</p>` : '';

function profileForm(profile, csrf, { personal = false, flash } = {}) {
  return `<section${personal ? ' class="form-panel"' : ''}><h2>Profile</h2>${flashMessage(flash)}${form('profile', csrf, `<div class="grid">
  ${field('firstName', 'First name', profile.firstName, { required: true, autocomplete: 'given-name' })}
  ${field('lastName', 'Last name', profile.lastName, { required: true, autocomplete: 'family-name' })}
  ${personal ? '' : field('email', 'Email', profile.email, { type: 'email', required: true, autocomplete: 'email' })}
  ${field('phone', 'Phone', profile.phone, { type: 'tel', required: true, autocomplete: 'tel', dir: 'ltr', wide: personal })}</div>`, 'Save profile')}</section>`;
}

function addressForm(a, csrf, { personal = false, flash } = {}) {
  const location = `${field('city', 'City', a.city, { required: true, autocomplete: 'address-level2' })}
${field('street', 'Street', a.street, { required: true, autocomplete: 'address-line1' })}
${field('houseNumber', 'House number', a.houseNumber, { required: true })}
${field('apartment', 'Apartment', a.apartment, { required: true })}`;
  const details = `${field('floor', 'Floor', a.floor)}
${field('entrance', 'Entrance', a.entrance)}
${field('notes', 'Notes for the courier', a.notes, { wide: true })}`;
  return `<section${personal ? ' class="form-panel"' : ''}><h2>Delivery address</h2>
<p class="meta">Used to work out delivery fees and minimum orders.${personal ? '' : ' Street and city may be in Hebrew.'}</p>${flashMessage(flash)}${form('address', csrf, personal ?
    `<fieldset><legend>Location</legend><div class="grid">${location}</div></fieldset>
<fieldset class="sub-fields"><legend>Delivery details</legend><div class="grid">${details}</div></fieldset>` :
    `<div class="grid">${location}${details}</div>`, 'Save address')}</section>`;
}

const unavailableProfile = '<section><h2>Profile and delivery address</h2><p>These details are temporarily unavailable.</p></section>';

export function renderPage({ profile, address, accounts, csrf, flash, vaultReady, profileUnavailable = false, personal = null }) {
  const a = address ?? {};
  const vaultNotice = vaultReady ? '' : '<p class="flash err">The server has no master key (GROCERY_MASTER_KEY), so the phone, address and logins cannot be saved yet.</p>';
  if (personal) {
    return accountPage(`<header class="account-heading"><span class="brand">Grocery</span><h1>Grocery account</h1>
${form('logout', csrf, '', 'Sign out', 'sign-out secondary')}
<dl class="sign-in-email"><dt>Sign-in email</dt><dd><bdi dir="ltr">${esc(personal.signInEmail || 'Unavailable')}</bdi></dd></dl></header>
${vaultNotice}${flash && !flash.area ? flashMessage(flash) : ''}${personalStores(personal, csrf, flash?.area === 'store' ? flash : undefined)}
${profileUnavailable ? `<div class="account-forms">${flash?.area === 'profile' || flash?.area === 'address' ? flashMessage(flash) : ''}${unavailableProfile}</div>` : `<div class="account-forms">${profileForm(profile, csrf, { personal: true, flash: flash?.area === 'profile' ? flash : undefined })}
${addressForm(a, csrf, { personal: true, flash: flash?.area === 'address' ? flash : undefined })}</div>`}`, personalAccountStyles);
  }
  return accountPage(`<header><h1>Grocery account</h1><p class="lede">Your details, delivery address and store logins for Grocery MCP. Phone numbers, address details and store logins are encrypted.</p></header>
${flashMessage(flash)}${vaultNotice}
<section><h2>Store logins</h2><div class="stores">${accounts.map(acc => storeCard(acc, csrf)).join('') || '<p class="meta">No stores are configured on this server.</p>'}</div></section>
${profileUnavailable ? unavailableProfile : `${profileForm(profile, csrf)}${addressForm(a, csrf)}`}`);
}
