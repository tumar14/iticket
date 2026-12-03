// Usage: node scripts/company-status.js list
//        node scripts/company-status.js approve|suspend|reactivate <company id>
// For the platform operator. Companies that register themselves are 'pending' and cannot sign in until approved.
// Before approving, confirm the registration by phone with the number the company gave, and check its operating permit.
import { pool } from '../src/db.js';

const [action, idArg] = process.argv.slice(2);
const NEXT = { approve: ['pending', 'active'], suspend: ['active', 'suspended'], reactivate: ['suspended', 'active'] };

try {
  if (action === 'list') {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.status, c.permit_number, c.contact_phone, c.created_at, o.full_name AS owner, o.email
         FROM companies c LEFT JOIN users o ON o.company_id = c.id AND o.role = 'owner'
        ORDER BY (c.status = 'pending') DESC, c.created_at`);
    for (const r of rows) {
      console.log(`${String(r.id).padStart(4)}  ${r.status.padEnd(9)}  ${r.name}  | owner ${r.owner ?? '-'} <${r.email ?? '-'}>  phone ${r.contact_phone ?? '-'}  permit ${r.permit_number ?? '-'}  registered ${r.created_at.toISOString().slice(0, 10)}`);
    }
    if (!rows.length) console.log('No companies');
  } else if (NEXT[action] && /^\d+$/.test(idArg ?? '')) {
    const [from, to] = NEXT[action];
    const { rows } = await pool.query('UPDATE companies SET status = $3 WHERE id = $1 AND status = $2 RETURNING name', [Number(idArg), from, to]);
    if (!rows[0]) {
      console.error(`Company ${idArg} was not found or is not ${from}; nothing changed`);
      process.exitCode = 1;
    } else {
      if (to === 'suspended') await pool.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE company_id = $1)', [Number(idArg)]);
      console.log(`${rows[0].name} is now ${to}`);
    }
  } else {
    console.error('Usage: node scripts/company-status.js list | approve|suspend|reactivate <company id>');
    process.exitCode = 2;
  }
} finally {
  await pool.end();
}
