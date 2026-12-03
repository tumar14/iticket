const $ = (id) => document.getElementById(id);

function say(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
  m.classList.toggle('hidden', !text);
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  say('');
  if ($('password').value !== $('password2').value) return say('The two passwords are not the same.', 'err');
  const button = e.submitter ?? $('form').querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        companyName: $('companyName').value.trim(), permitNumber: $('permit').value.trim() || undefined, address: $('address').value.trim() || undefined,
        fullName: $('fullName').value.trim(), email: $('email').value.trim(), phone: $('phone').value.trim(),
        password: $('password').value, acceptedTerms: $('terms').checked,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 429) throw new Error('Too many attempts. Please try again later.');
    if (!res.ok) throw new Error(json.message ?? 'Registration failed');
    $('password').value = '';
    $('password2').value = '';
    $('form').classList.add('hidden');
    $('done').classList.remove('hidden');
  } catch (err) {
    say(err.message, 'err');
  } finally {
    button.disabled = false;
  }
});
