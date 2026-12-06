const start = '/account/register';
const confirm = start + '/confirm';
const escapeHref = url => url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const copy = {
  request: ['Create your Grocery account', 'Start with your email address. You’ll add a passkey after you confirm your email.'],
  sent: ['Check your inbox', 'If the address can be used, a confirmation email will arrive shortly. Use the button in the email or enter the code here. If it doesn’t arrive, wait 15 minutes before trying again.'],
  confirm: ['Confirm your email', 'Use the confirmation link or enter the code from your Grocery email.'],
  handoff: ['Set up your passkey', 'Continue to Pocket ID to create and use your passkey.'],
  retry: ['Finish with your passkey', 'Grocery couldn’t verify the sign-in for this registration. Try again with the passkey you just set up.'],
  resume: ['Finish with your passkey', 'Your email is confirmed. Continue with the passkey you set up for this account.'],
};

const styles = `
:root{color-scheme:light;--background:#edf3ee;--ink:#17392f;--muted:#405c50;--paper:#fff;--line:#d5e0d7;--action:#205541;--focus:#8a5d00;--label:#f4da78;--alert:#953126;--alert-bg:#fff0eb}
*{box-sizing:border-box}body{margin:0;background:var(--background);color:var(--ink);font:1rem/1.55 system-ui,-apple-system,sans-serif}
main{width:min(100%,36rem);margin-inline:auto;padding:clamp(1.25rem,8vw,4.5rem) 1rem 2rem}
.card{background:var(--paper);border:1px solid var(--line);border-radius:1.5rem;overflow:hidden}
header,.content{padding-inline:clamp(1.2rem,5vw,2.1rem)}header{padding-top:1.65rem}
.brand{display:inline-block;padding:.28rem .7rem;border-radius:.45rem;background:var(--label);color:var(--ink);font-weight:750}
h1{font:700 clamp(1.9rem,8vw,2.8rem)/1.08 Georgia,serif;letter-spacing:-.025em;margin:1.05rem 0 .65rem}
p{margin:0 0 1rem}.intro{color:var(--muted);max-width:34ch}.content{padding-block:.75rem 1.8rem}
form{display:grid;align-items:start;gap:.8rem}form+form:not([hidden]){margin-top:1.1rem;padding-top:1.1rem;border-top:1px solid var(--line)}
label{display:grid;gap:.35rem;font-weight:650}input{width:100%;min-height:3rem;padding:.65rem .75rem;border:1px solid #809887;border-radius:.55rem;background:#f9fbf9;color:var(--ink);font:inherit}
input[name=code]{font-family:ui-monospace,Menlo,monospace}.button{justify-self:start;display:inline-flex;align-items:center;min-height:2.9rem;padding:.65rem 1.1rem;border:0;border-radius:.55rem;background:var(--action);color:#fff;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}
a{color:var(--action);text-underline-offset:.2em}:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
footer{padding:1rem clamp(1.2rem,5vw,2.1rem);border-top:1px solid var(--line);background:#f8faf8;font-size:.92rem}
.notice{color:var(--alert);background:var(--alert-bg);padding:.8rem;border-radius:.55rem}.muted{color:var(--muted);font-size:.9rem}
altcha-widget{max-width:100%}[hidden]{display:none}
@media(max-width:350px){.button{justify-self:stretch;justify-content:center}}
`;

export function renderRegistration(step, { challengeError = false, confirmationError = false, issuerHandoff = '' } = {}) {
  const [title, description] = copy[step];
  const content = {
    request: `<link rel="stylesheet" href="${start}/assets/altcha.css">
      <script type="module" src="${start}/assets/bootstrap.js"></script>
      ${challengeError ? '<p class="notice" role="alert">Complete the verification again, then request a code.</p>' : ''}
      <form method="post" action="${start}">
      <label>Email address<input name="email" type="email" autocomplete="email" maxlength="120" required></label>
      <altcha-widget auto="off" challenge="${start}/challenge" name="altcha" type="checkbox" workers="2"
        configuration='{"humanInteractionSignature":false}'></altcha-widget>
      <noscript><p class="notice">Enable JavaScript to complete verification.</p></noscript>
      <button class="button" type="submit">Send confirmation email</button></form>`,
    sent: `<a class="button" href="${confirm}">Enter verification code</a>`,
    confirm: `<script type="module" src="${start}/assets/confirm.js"></script>
      ${confirmationError ? '<p class="notice" role="alert">This confirmation could not be completed. Check your code, or start again after it expires.</p>' : ''}
      <form id="link-confirmation" method="post" action="${confirm}" hidden>
      <input type="hidden" name="proof"><button class="button" type="submit">Confirm email</button></form>
      <form method="post" action="${confirm}">
      <label>Verification code<input name="code" type="text" autocomplete="one-time-code" dir="ltr" spellcheck="false" maxlength="80" required></label>
      <button class="button" type="submit">Confirm with code</button></form>`,
    handoff: `<script type="module" src="${start}/assets/handoff.js"></script>
      <a id="passkey-handoff" class="button" href="${escapeHref(issuerHandoff)}" rel="noreferrer">Continue to Pocket ID</a>`,
    retry: `<a class="button" href="${start}/continue">Try your passkey again</a>`,
    resume: `<a class="button" href="${start}/continue">Continue with passkey</a>`,
  }[step];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Grocery</title><style>${styles}</style></head>
<body><main><article class="card"><header><span class="brand">Grocery</span><h1>${title}</h1>
<p class="intro">${description}</p></header><div class="content">${content}</div>
<footer><a href="/account">Back to Grocery account</a></footer></article></main></body></html>`;
}
