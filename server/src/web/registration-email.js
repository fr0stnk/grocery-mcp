const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

export function registrationEmailMessage(origin, code, proof) {
  const confirm = new URL('/account/register/confirm', origin);
  const manual = confirm.href;
  confirm.hash = new URLSearchParams({ proof }).toString();
  const link = escapeHtml(confirm.href);
  const displayCode = /^[A-F0-9]{20}$/.test(code) ? code.match(/.{4}/g).join(' ') : code;
  const safeCode = escapeHtml(displayCode);
  const subject = 'Confirm your email for Grocery';

  const text = [
    'Confirm your email to create your Grocery account.',
    '',
    'Confirm email: ' + confirm.href,
    '',
    'Or enter this code at ' + manual,
    'Verification code: ' + displayCode,
    '',
    'The link and code expire in 15 minutes. Next you’ll set up your passkey.',
    'If you didn’t request a Grocery account, you can ignore this email.',
  ].join('\n');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;background:#edf3ee;color:#17392f;font:16px/1.55 Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#edf3ee"><tr><td align="center" style="padding:28px 14px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;max-width:560px;background:#ffffff;border:1px solid #d5e0d7;border-radius:20px">
<tr><td style="padding:28px 28px 10px"><span style="display:inline-block;padding:6px 12px;background:#f4da78;border-radius:7px;color:#213e34;font-size:15px;font-weight:bold">Grocery</span></td></tr>
<tr><td style="padding:8px 28px 28px">
<h1 style="margin:0 0 12px;color:#17392f;font:700 33px/1.16 Georgia,serif">Confirm your email</h1>
<p style="margin:0 0 22px;color:#405c50">After you confirm, you’ll set up a passkey for future sign-ins.</p>
<table role="presentation" cellspacing="0" cellpadding="0"><tr><td bgcolor="#205541" style="border-radius:8px">
<a href="${link}" style="display:inline-block;padding:12px 20px;color:#ffffff;text-decoration:none;font-weight:bold">Confirm email</a>
</td></tr></table>
<p style="margin:26px 0 8px;color:#405c50">Prefer to enter a code? Use this on the <a href="${escapeHtml(manual)}" style="color:#205541;text-decoration:underline">confirmation page</a>.</p>
<p style="margin:0;padding:13px 15px;background:#edf3ee;border:1px solid #d5e0d7;border-radius:8px;color:#17392f;font:700 17px/1.5 Consolas,monospace;overflow-wrap:anywhere;word-break:break-all" dir="ltr">${safeCode}</p>
<p style="margin:18px 0 0;color:#405c50;font-size:14px">The link and code expire in 15 minutes.</p>
</td></tr>
<tr><td style="border-top:1px solid #d5e0d7;padding:18px 28px;color:#405c50;font-size:13px">If you didn’t request a Grocery account, you can ignore this email.</td></tr>
</table></td></tr></table></body></html>`;

  return { subject, text, html };
}
