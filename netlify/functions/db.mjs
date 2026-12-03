// =====================================================================
//  Netlify Function : ตัวกลางระหว่างเกมกับ Turso
//  - URL และ Token อยู่ใน Environment Variables ของ Netlify (ไม่อยู่ในโค้ด)
//  - รับเฉพาะคำสั่ง SQL ที่อยู่ใน "รายการอนุญาต" (ALLOWED) เท่านั้น
//    ต่อให้มีคนเปิด DevTools ก็สั่ง DROP TABLE / DELETE ไม่ได้
// =====================================================================

const URL_DB = (process.env.TURSO_URL || '').replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
const TOKEN  = process.env.TURSO_TOKEN || '';

// ย่อช่องว่าง/ขึ้นบรรทัดใหม่ให้เหลือช่องว่างเดียว เพื่อเทียบข้อความได้ตรงกัน
const norm = q => String(q).replace(/\s+/g, ' ').trim();

const ALLOWED = new Set([
  // บันทึกผล + ตารางคะแนน
  `INSERT INTO results (player_name, pieces, time_ms, moves, mode, room_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  `SELECT player_name, pieces, time_ms, moves, mode, created_at FROM results ORDER BY time_ms ASC LIMIT 20`,
  `SELECT player_name, pieces, time_ms, moves, mode, created_at FROM results WHERE pieces = ? ORDER BY time_ms ASC LIMIT 20`,
  // ห้องแข่ง 2 เครื่อง
  `INSERT INTO rooms (code, pieces, image, order_json, host_name, status, created_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?)`,
  `SELECT guest_name FROM rooms WHERE code = ?`,
  `UPDATE rooms SET status = 'playing', started_at = ? WHERE code = ?`,
  `SELECT pieces, image, order_json, host_name, guest_name, status FROM rooms WHERE code = ?`,
  `UPDATE rooms SET guest_name = ? WHERE code = ? AND guest_name IS NULL`,
  `SELECT status, started_at FROM rooms WHERE code = ?`,
  // host / guest (เขียนแยกไว้ทีละบรรทัด ไม่ปล่อยให้ผู้ใช้ประกอบชื่อคอลัมน์เอง)
  ...['host', 'guest'].flatMap(w => [
    `UPDATE rooms SET ${w}_progress = ? WHERE code = ?`,
    `UPDATE rooms SET ${w}_time = ?, ${w}_progress = 100 WHERE code = ?`,
    `UPDATE rooms SET ${w}_time = -1 WHERE code = ?`,
    `SELECT ${w}_progress AS p, ${w}_time AS t FROM rooms WHERE code = ?`,
  ]),
].map(norm));

const INIT = [
  `CREATE TABLE IF NOT EXISTS results (
      id INTEGER PRIMARY KEY AUTOINCREMENT, player_name TEXT NOT NULL, pieces INTEGER NOT NULL,
      time_ms INTEGER NOT NULL, moves INTEGER NOT NULL, mode TEXT NOT NULL, room_code TEXT,
      created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY, pieces INTEGER NOT NULL, image TEXT NOT NULL, order_json TEXT NOT NULL,
      host_name TEXT NOT NULL, guest_name TEXT, status TEXT NOT NULL DEFAULT 'waiting',
      started_at INTEGER, host_progress INTEGER DEFAULT 0, guest_progress INTEGER DEFAULT 0,
      host_time INTEGER, guest_time INTEGER, created_at INTEGER NOT NULL)`,
];

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

function toArg(v){
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number')
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  return { type: 'text', value: String(v) };
}

async function turso(query, args = []){
  const res = await fetch(URL_DB + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [
      { type: 'execute', stmt: { sql: query, args: args.map(toArg) } },
      { type: 'close' },
    ]}),
  });
  if (!res.ok) throw new Error('Turso HTTP ' + res.status);
  const r = (await res.json()).results[0];
  if (r.type === 'error') throw new Error(r.error.message);
  const { cols, rows, affected_row_count } = r.response.result;
  return {
    affected: affected_row_count,
    rows: rows.map(row => Object.fromEntries(row.map((cell, i) => [
      cols[i].name,
      cell.type === 'null' ? null : cell.type === 'integer' ? Number(cell.value) : cell.value,
    ]))),
  };
}

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'ใช้ได้เฉพาะ POST' }, 405);
  if (!URL_DB || !TOKEN) return json({ error: 'ยังไม่ได้ตั้งค่า TURSO_URL / TURSO_TOKEN บน Netlify' }, 500);

  let body;
  try { body = await req.json(); } catch { return json({ error: 'ข้อมูลไม่ถูกต้อง' }, 400); }

  try {
    // สร้างตาราง
    if (body.action === 'init'){
      for (const q of INIT) await turso(norm(q));
      return json({ ok: true });
    }

    // คำสั่ง SQL ต้องอยู่ในรายการอนุญาตเท่านั้น
    const q = norm(body.q);
    if (!ALLOWED.has(q)) return json({ error: 'คำสั่งนี้ไม่ได้รับอนุญาต' }, 403);

    const args = body.args ?? [];
    const okArg = v => v === null || (typeof v === 'number' && Number.isFinite(v)) ||
                       (typeof v === 'string' && v.length <= 1_500_000);   // รูปภาพ base64 ใหญ่ได้ราว 1.5MB
    if (!Array.isArray(args) || args.length > 10 || !args.every(okArg))
      return json({ error: 'ค่าที่ส่งมาไม่ถูกต้อง' }, 400);
    return json(await turso(q, args));
  } catch (e){
    console.error(e);                       // รายละเอียดดูได้ใน Netlify > Logs
    return json({ error: 'ฐานข้อมูลมีปัญหา กรุณาลองใหม่' }, 502);   // ไม่ส่งรายละเอียดภายในกลับไปให้ผู้ใช้
  }
};
