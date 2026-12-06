export const personalAccountStyles = `
:root {
  color-scheme: light;
  --bg: #edf3ee;
  --surface: #fff;
  --ink: #17392f;
  --muted: #405c50;
  --line: #d5e0d7;
  --control: #839b8a;
  --input: #f9fbf9;
  --accent: #205541;
  --button-text: #fff;
  --focus: #8a5d00;
  --label: #f4da78;
  --good: #205541;
  --good-bg: #e5f2e8;
  --warn: #794b04;
  --warn-bg: #fcf1d8;
  --bad: #953126;
  --bad-bg: #fff0eb;
  --neutral-bg: #edf3ee;
}

@media(prefers-color-scheme:dark) {
  :root {
    color-scheme: dark;
    --bg: #111d17;
    --surface: #1a2a21;
    --ink: #f0f7ef;
    --muted: #b7cbbb;
    --line: #3a5143;
    --control: #758d7c;
    --input: #15231b;
    --accent: #a5dbb6;
    --button-text: #13281d;
    --focus: #f4da78;
    --good: #b6e4c4;
    --good-bg: #294738;
    --warn: #ffe4a3;
    --warn-bg: #463719;
    --bad: #ffc1b4;
    --bad-bg: #512b25;
    --neutral-bg: #26382d;
  }
}

main {
  max-width: 70rem;
  padding: clamp(1rem,4vw,3rem) clamp(1rem,4vw,2.4rem) 3rem;
  gap: clamp(1.25rem,3vw,2.3rem);
}

main>* {
  min-width: 0;
}

.account-heading {
  padding-block-end: clamp(1rem,3vw,1.8rem);
  border-bottom: 1px solid var(--line);
  display: grid;
  grid-template-columns: minmax(0,1fr) auto;
  column-gap: 1rem;
  align-items: start;
}

.brand {
  justify-self: start;
  display: inline-block;
  background: var(--label);
  color: #17392f;
  border-radius: .45rem;
  padding: .28rem .7rem;
  font-weight: 750;
}

.account-heading h1 {
  grid-column: 1/-1;
  font: 700 clamp(1.95rem,5vw,3.55rem)/1.08 Georgia,serif;
  letter-spacing: -.025em;
  margin: .78rem 0 .65rem;
}

.account-heading .sign-out {
  grid-column: 2;
  grid-row: 1;
  align-self: start;
  margin: 0;
}

.sign-in-email {
  grid-column: 1/-1;
  min-width: 0;
  margin: 0;
}

.sign-in-email dt {
  color: var(--muted);
  font-size: .875rem;
}

.sign-in-email dd {
  margin: 0;
  font-weight: 650;
  overflow-wrap: anywhere;
  user-select: text;
}

.account-section {
  background: none;
  border: 0;
  border-radius: 0;
  padding: 0;
  min-width: 0;
}

.section-title {
  font-size: clamp(1.25rem,2.75vw,1.5rem);
  margin-block-end: .65rem;
  line-height: 1.2;
}

.section-intro {
  margin: 0 0 .85rem;
  color: var(--muted);
}

.store-grid, .account-forms {
  display: grid;
  grid-template-columns: minmax(0,1fr);
  align-items: start;
  gap: 1rem;
}

.store-group, .form-panel {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 1rem;
  padding: clamp(.85rem,3vw,1.35rem);
}

.store-group h3 {
  margin: 0;
  font-size: 1.12rem;
}

.store-group h4 {
  margin: 0;
  font-size: 1rem;
  overflow-wrap: anywhere;
}

.store-group p, .store-group .actions, .form-panel .flash {
  margin: 0;
}

.store-group, .account-entry {
  display: grid;
  gap: .75rem;
  min-width: 0;
}

.account-entry+.account-entry, .store-group summary+div, .sub-fields {
  border-top: 1px solid var(--line);
  padding-block-start: .8rem;
}

.store-group header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: .5rem;
  flex-wrap: wrap;
}

.entry-meta {
  display: flex;
  flex-wrap: wrap;
  gap: .35rem .65rem;
  align-items: center;
  color: var(--muted);
  font-size: .875rem;
}

.entry-meta b {
  color: var(--ink);
}

.pill {
  display: inline-block;
  padding: .2rem .55rem;
  font-size: .81rem;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.account-entry>a, .account-entry>details>summary {
  justify-self: start;
}

.account-detail-link {
  font-weight: 650;
}

.hint {
  overflow-wrap: anywhere;
}

.member {
  padding-block: .65rem;
  border-bottom: 1px solid var(--line);
}

.member p {
  overflow-wrap: anywhere;
}

.store-controls {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;
}

.store-controls form {
  max-width: 100%;
}

.form-panel {
  min-width: 0;
}

.form-panel h2 {
  margin-bottom: .65rem;
}

.form-panel .meta {
  font-size: .92rem;
  margin: 0 0 .8rem;
}

.form-panel .flash {
  margin-block-end: .8rem;
}

.form-panel form, .field {
  min-width: 0;
}

.grid {
  grid-template-columns: repeat(2,minmax(0,1fr));
  gap: .7rem;
}

.field span {
  font-size: .88rem;
  font-weight: 650;
}

.field em {
  font-size: .81em;
  font-weight: 400;
  opacity: 1;
}

.field span, .section-intro {
  overflow-wrap: anywhere;
}

fieldset {
  min-width: 0;
  border: 0;
  padding: 0;
  margin: 0;
}

legend {
  padding: 0;
  font-weight: 650;
  color: var(--muted);
  margin-bottom: .4rem;
}

input:not([type=hidden]), select, textarea {
  min-width: 0;
  min-height: 2.8rem;
  background: var(--input);
  border-color: var(--control);
  font-size: 1rem;
}

input[type=hidden] {
  display: none;
}

button, .button {
  min-height: 2.75rem;
  color: var(--button-text);
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}

.actions {
  justify-content: flex-start;
}

.secondary button {
  background: transparent;
  color: var(--accent);
  border: 1px solid var(--control);
}

.secondary button:hover {
  background: var(--neutral-bg);
}

a {
  color: var(--accent);
  text-underline-offset: .2em;
  overflow-wrap: anywhere;
}

code {
  overflow-wrap: anywhere;
}

main :focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 3px;
}

@media(min-width:42rem) {
  .store-grid, .account-forms {
    grid-template-columns: repeat(2,minmax(0,1fr));
  }
}
`;
