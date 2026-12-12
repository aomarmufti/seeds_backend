// api/enrolments.js — who may write what.
//
// The permission model is the whole point of this table: rate and tutor are
// commercial facts, and the design rule is that the student asks, the tutor
// teaches, and the admin decides. These assert the boundary rather than the
// happy path, because the boundary is what was wrong.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, makeRes } = require('./helpers/loadWithMocks');

const ENROLMENT_ID = '22222222-2222-2222-2222-222222222222';

const familyCaller = { id: 'parent-1', role: 'student', email: 'parent@example.com' };
const adminCaller = { id: 'admin-1', role: 'admin', email: 'admin@example.com' };

function dbForFamily({ patched } = {}) {
  return {
    dbGet: async (p) => {
      if (p.startsWith('/enrolments?id=eq.')) return [{ id: ENROLMENT_ID, student_id: 'stu-1', status: 'active', rate_pence: 4000 }];
      if (p.startsWith('/students?parent_email=eq.')) return [{ id: 'stu-1' }];
      if (p.startsWith('/students?id=eq.')) return [{ id: 'stu-1' }];
      if (p.startsWith('/tutors?id=eq.')) return [{ id: 'tut-1' }];
      return [];
    },
    dbPatch: async (path, body) => { patched?.push({ path, body }); return { id: ENROLMENT_ID, ...body }; },
    dbPost: async (path, body) => ({ id: 'new-1', ...body }),
  };
}

// ── The escalation this file exists for ────────────────────────────────────
// The role check validated `status` and then applied every field on the body
// regardless of who sent it. Omitting `status` skipped the only check there
// was, so a family could set its own price.

test('a family cannot set its own rate on its own enrolment', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, rate_pence: 1 } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(patched.length, 0, 'nothing may be written');
});

test('a family cannot hand itself a tutor', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, tutor_id: 'tut-1' } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(patched.length, 0);
});

test('a family smuggling rate alongside a legitimate pause is refused entirely', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, status: 'paused', rate_pence: 1 } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(patched.length, 0, 'the valid half must not be applied either');
});

// ── What a family legitimately may do ──────────────────────────────────────

test('a family can pause its own enrolment', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, status: 'paused' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(patched[0].body, { status: 'paused' });
});

test('ending an enrolment stamps ended_at server-side', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, status: 'ended' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(patched[0].body.status, 'ended');
  assert.ok(patched[0].body.ended_at, 'ended_at is set for them');
});

test('a family cannot activate its own enrolment', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily(),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, status: 'active' } }, res);
  assert.equal(res.statusCode, 400);
});

test('a family cannot touch another family\'s enrolment', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => ({ id: 'parent-2', role: 'student', email: 'other@example.com' }) },
    db: {
      dbGet: async (p) => {
        if (p.startsWith('/enrolments?id=eq.')) return [{ id: ENROLMENT_ID, student_id: 'stu-1' }];
        if (p.startsWith('/students?parent_email=eq.')) return [{ id: 'stu-99' }];
        return [];
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, status: 'paused' } }, res);
  assert.equal(res.statusCode, 403);
});

// An admin retains everything, which is what the restriction is relative to.
test('an admin can still set rate and tutor', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, rate_pence: 5000, tutor_id: 'tut-1' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(patched[0].body.rate_pence, 5000);
  assert.equal(patched[0].body.tutor_id, 'tut-1');
});

// ── Requesting a subject ───────────────────────────────────────────────────

test('a family can request a subject, and it lands as pending with no tutor', async () => {
  let posted;
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: {
      ...dbForFamily(),
      dbPost: async (path, body) => { posted = body; return { id: 'new-1', ...body }; },
    },
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { subject: 'Chemistry', level: 'GCSE' } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(posted.status, 'pending');
  assert.equal(posted.tutor_id, null);
  assert.equal(posted.student_id, 'stu-1', 'resolved from the login, not the body');
});

test('a subject request cannot name its own tutor or rate', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily(),
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { subject: 'Chemistry', level: 'GCSE', tutor_id: 'tut-1' } }, res);
  assert.equal(res.statusCode, 403);
});

test('a subject request cannot create itself already active', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily(),
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { subject: 'Chemistry', level: 'GCSE', status: 'active' } }, res);
  assert.equal(res.statusCode, 403);
});

test('a family cannot request an enrolment for another family', async () => {
  let posted;
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: {
      ...dbForFamily(),
      dbPost: async (path, body) => { posted = body; return { id: 'new-1', ...body }; },
    },
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { student_id: 'someone-else', subject: 'Chemistry', level: 'GCSE' } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(posted.student_id, 'stu-1', 'the body\'s student_id is ignored');
});

test('a tutor still cannot modify an enrolment', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => ({ id: 'tutor-1', role: 'tutor', email: 'tutor@example.com' }) },
    db: dbForFamily(),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, status: 'ended' } }, res);
  assert.equal(res.statusCode, 403);
});

// ── The admin enrolment editor ─────────────────────────────────────────────
// Admin places families: picks the account, the subject and level, a tutor
// and a rate. These cover the rules that keep that honest.

function adminDb({ posted = [], patched = [], profile, existingStudent, tutor = { id: 'tut-1', name: 'Ms Tutor' }, current } = {}) {
  return {
    dbGet: async (p) => {
      if (p.startsWith('/profiles?id=eq.')) return profile ? [profile] : [];
      if (p.startsWith('/students?parent_email=eq.')) return existingStudent ? [existingStudent] : [];
      if (p.startsWith('/students?id=eq.')) return [{ id: 'stu-1', parent_email: 'fam@example.com', assigned_tutor: null }];
      if (p.startsWith('/tutors?id=eq.')) return tutor ? [tutor] : [];
      if (p.startsWith('/enrolments?id=eq.')) return [current || { id: ENROLMENT_ID, student_id: 'stu-1', status: 'pending', tutor_id: null }];
      return [];
    },
    dbPost: async (path, body) => { posted.push({ path, body }); return { id: path === '/students' ? 'stu-new' : 'enr-new', ...body }; },
    dbPatch: async (path, body) => { patched.push({ path, body }); return { id: ENROLMENT_ID, ...body }; },
  };
}

function withAudit(audits) {
  return { 'lib/auditLog.js': { logAdminAction: async (entry) => { audits.push(entry); } } };
}

test('admin can enrol a family account that has no student record yet', async () => {
  const posted = [];
  const audits = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ posted, profile: { email: 'Fam@Example.com', full_name: 'Amira Khan', role: 'student' } }),
    extra: withAudit(audits),
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { account_id: 'acct-1', subject: 'Maths', level: 'GCSE' } }, res);
  assert.equal(res.statusCode, 201);
  const student = posted.find((p) => p.path === '/students');
  assert.ok(student, 'creates the students row');
  assert.equal(student.body.parent_email, 'fam@example.com');
  const enrolment = posted.find((p) => p.path === '/enrolments');
  assert.equal(enrolment.body.student_id, 'stu-new');
  assert.equal(enrolment.body.rate_pence, 4000);
  assert.equal(audits[0].action, 'create-enrolment');
});

test('admin enrolling an account reuses its existing student record', async () => {
  const posted = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ posted, profile: { email: 'fam@example.com', full_name: 'A', role: 'student' }, existingStudent: { id: 'stu-1' } }),
    extra: withAudit([]),
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { account_id: 'acct-1', subject: 'Maths', level: 'A-Level' } }, res);
  assert.equal(res.statusCode, 201);
  assert.ok(!posted.some((p) => p.path === '/students'));
  assert.equal(posted.find((p) => p.path === '/enrolments').body.student_id, 'stu-1');
  assert.equal(posted.find((p) => p.path === '/enrolments').body.rate_pence, 4500);
});

test('admin cannot enrol a tutor account as a family', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ profile: { email: 't@example.com', role: 'tutor' } }),
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { account_id: 'acct-1', subject: 'Maths', level: 'GCSE' } }, res);
  assert.equal(res.statusCode, 400);
});

test('an enrolment cannot be created active without a tutor', async () => {
  const posted = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ posted }),
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { student_id: 'stu-1', subject: 'Maths', level: 'GCSE', status: 'active' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(posted.length, 0);
});

test('a rate in pounds rather than pence is refused', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb(),
  });
  for (const rate_pence of [45.5, -1, 4500000, '4500']) {
    const res = makeRes();
    await handler({ method: 'POST', query: {}, body: { student_id: 'stu-1', subject: 'Maths', level: 'GCSE', rate_pence } }, res);
    assert.equal(res.statusCode, 400, `rate ${rate_pence}`);
  }
});

test('placing a family with a tutor fills in their assigned tutor when they had none', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ patched }),
    extra: withAudit([]),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, tutor_id: 'tut-1', status: 'active' } }, res);
  assert.equal(res.statusCode, 200);
  assert.ok(patched.some((p) => p.path.startsWith('/enrolments?') && p.body.tutor_id === 'tut-1' && p.body.status === 'active'));
  assert.ok(patched.some((p) => p.path === '/students?id=eq.stu-1' && p.body.assigned_tutor === 'Ms Tutor'));
  assert.ok(patched.some((p) => p.path.startsWith('/profiles?email=eq.') && p.path.includes('assigned_tutor=is.null')));
});

test('admin can correct level and subject, and the change is audited with before and after', async () => {
  const patched = [];
  const audits = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ patched, current: { id: ENROLMENT_ID, student_id: 'stu-1', status: 'active', tutor_id: 'tut-1', level: 'GCSE', subject: 'Maths' } }),
    extra: withAudit(audits),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, level: 'A-Level', subject: ' Further Maths ' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(patched[0].body, { level: 'A-Level', subject: 'Further Maths' });
  assert.equal(audits[0].action, 'update-enrolment');
  assert.deepEqual(audits[0].details.before, { level: 'GCSE', subject: 'Maths' });
});

test('taking the tutor off an active enrolment is refused', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ patched, current: { id: ENROLMENT_ID, student_id: 'stu-1', status: 'active', tutor_id: 'tut-1' } }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, tutor_id: '' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(patched.length, 0);
});

test('assigning a tutor that does not exist is refused', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: adminDb({ patched, tutor: null }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, tutor_id: 'nobody' } }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(patched.length, 0);
});

test('a family cannot change the level of its own enrolment', async () => {
  const patched = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: dbForFamily({ patched }),
  });
  const res = makeRes();
  await handler({ method: 'PATCH', query: {}, body: { id: ENROLMENT_ID, level: 'KS3' } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(patched.length, 0);
});

test('an approved family with no record yet sees no enrolments rather than an error', async () => {
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: { dbGet: async () => [] },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, []);
});

test('an approved family with no record yet can still request a subject', async () => {
  const posted = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => familyCaller },
    db: {
      dbGet: async (p) => {
        if (p.startsWith('/profiles?id=eq.')) return [{ full_name: 'Parent Name' }];
        if (p.startsWith('/students?id=eq.')) return [{ id: 'stu-new' }];
        return [];
      },
      dbPost: async (path, body) => { posted.push({ path, body }); return { id: path === '/students' ? 'stu-new' : 'enr-1', ...body }; },
    },
  });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, body: { subject: 'Chemistry', level: 'GCSE', student_id: 'someone-else' } }, res);
  assert.equal(res.statusCode, 201);
  const enrolment = posted.find((p) => p.path === '/enrolments');
  assert.equal(enrolment.body.student_id, 'stu-new', 'the body student_id is ignored');
  assert.equal(enrolment.body.status, 'pending');
});

test('GET embeds the student so a tutor can see who an enrolment is for', async () => {
  const paths = [];
  const handler = loadWithMocks('api/enrolments.js', {
    auth: { requireAuth: async () => adminCaller },
    db: { dbGet: async (p) => { paths.push(p); return []; } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: {} }, res);
  assert.ok(paths[0].includes('students(student_name'));
});
