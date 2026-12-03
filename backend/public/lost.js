const token = decodeURIComponent(location.pathname.split('/')[2] ?? '');
const $ = (id) => document.getElementById(id);

function say(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
  m.classList.toggle('hidden', !text);
}

async function call(path, opts) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 429 ? 'You have sent several reports in a short time. Please try again later.' : (json.message ?? 'Something went wrong'));
  return json;
}

const isoDay = (d) => d.toISOString().slice(0, 10);

async function init() {
  try {
    const bus = await call(`/public/lost/${encodeURIComponent(token)}`);
    $('title').textContent = `Lost something on bus ${bus.registration}?`;
  } catch (e) {
    $('title').textContent = 'We could not find this bus';
    say('This link does not match a bus. Please scan the code on the bus again, or contact the bus company.', 'err');
    return;
  }
  const today = new Date();
  $('date').max = isoDay(today);
  $('date').min = isoDay(new Date(today.getTime() - 90 * 86_400_000));
  $('date').value = isoDay(today);
  $('form').classList.remove('hidden');
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!$('phone').value.trim() && !$('email').value.trim()) { say('Please give a phone number or an email address so we can reach you.', 'err'); return; }
  $('send').disabled = true;
  try {
    const r = await call(`/public/lost/${encodeURIComponent(token)}`, {
      method: 'POST',
      body: JSON.stringify({
        itemDescription: $('item').value.trim(), journeyDate: $('date').value, approxTime: $('time').value.trim() || undefined,
        seatNumber: $('seat').value ? Number($('seat').value) : undefined, contactName: $('name').value.trim() || undefined,
        contactPhone: $('phone').value.trim() || undefined, contactEmail: $('email').value.trim() || undefined,
      }),
    });
    $('form').classList.add('hidden');
    say('');
    $('done').replaceChildren(
      Object.assign(document.createElement('h2'), { textContent: 'Report sent' }),
      Object.assign(document.createElement('p'), { textContent: `Thank you. The bus company for ${r.registration} has your report and will contact you if the item is found.` }),
    );
    $('done').classList.remove('hidden');
  } catch (err) {
    say(err.message, 'err');
    $('send').disabled = false;
  }
});

init();
