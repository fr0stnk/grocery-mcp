const proof = new URLSearchParams(globalThis.location.hash.slice(1)).get('proof');
if (globalThis.location.hash) globalThis.history.replaceState(null, '', globalThis.location.pathname);
if (proof && /^[A-Za-z0-9_-]{43}$/.test(proof)) {
  const form = globalThis.document.getElementById('link-confirmation');
  form.elements.namedItem('proof').value = proof;
  form.hidden = false;
  form.querySelector('button').focus();
}
