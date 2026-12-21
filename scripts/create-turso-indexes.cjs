const { executeTursoQuery } = (() => {
  const TURSO_URL = (process.env.TURSO_DATABASE_URL || 'libsql://gnbvg-hostel-hlaharibai.aws-ap-south-1.turso.io')
    .replace(/^libsql:\/\//, 'https://')
    .replace(/^http:\/\//, 'https://')
    .replace(/\/+$/, '') + '/v2/pipeline';
  const TURSO_TOKEN =
    process.env.TURSO_AUTH_TOKEN ||
    'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTU0NTQ1MTgsImlkIjoiMDFhMjA5NmQtMzQwMS03YmI3LTgyMmMtZWFjZGJjODQxMmZhIiwia2lkIjoiX2FYcTJZMVRFdW4zbGVwTVhGS0FBT241blE2X3V3NGo5am9MOVg0M1k0VSIsInJpZCI6IjYyZDI1NWYxLTA1ZmItNDM4Zi05ZWJjLTZmZjZjNDdkZThhNiJ9.i29MHw9Zt9k1P4Q-RQFMOmB6cpYzLq_9SdLG_KuX2HsCOlo2D2UIQGbpEpflw0VSII904ZsxD-pFt4ijUuJyCA';

  return {
    async executeTursoQuery(statements) {
      const requests = statements.map((sql) => ({ type: 'execute', stmt: { sql } }));
      requests.push({ type: 'close' });
      const res = await fetch(TURSO_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TURSO_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requests }),
      });
      if (!res.ok) {
        throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
      }
      return res.json();
    },
  };
})();

const INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date)',
  'CREATE INDEX IF NOT EXISTS idx_attendance_roll_date ON attendance(roll_number, date)',
  'CREATE INDEX IF NOT EXISTS idx_attendance_student_date ON attendance(student_id, date)',
  'CREATE INDEX IF NOT EXISTS idx_outpasses_roll_status ON outpasses(roll_number, status, from_date, to_date)',
  'CREATE INDEX IF NOT EXISTS idx_outpasses_status_dates ON outpasses(status, from_date, to_date)',
  'CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)',
];

(async () => {
  const data = await executeTursoQuery(INDEX_STATEMENTS);
  let hasError = false;
  INDEX_STATEMENTS.forEach((sql, i) => {
    const item = data.results?.[i];
    if (item?.type === 'error') {
      hasError = true;
      console.error(`FAILED [${sql}]: ${item.error?.code || ''} ${item.error?.message || ''}`);
    } else {
      console.log(`OK: ${sql}`);
    }
  });
  if (hasError) process.exit(1);
})().catch((err) => {
  console.error('Index creation error:', err.message);
  process.exit(1);
});
