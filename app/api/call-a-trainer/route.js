// app/api/call-a-trainer/route.js
// Call a Trainer archive. Keep existing dashboard and progress sync unchanged.
import { NextResponse } from 'next/server';
import { auth0 } from '../../../lib/auth0';
import { db } from '../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Deliberately allowlist the three approved event types, NOT event name prefixes.
// Trevor Lintzen's Calendly event type is not included.
const TRAINERS = new Map([
  ['bba00f7c-9f34-4537-bb3a-29f24f27ae06', { name: 'Leann Holland', first: 'leann' }],
  ['d78c1be2-e6c4-4dd6-932d-3973013ac3dc', { name: 'Melanie Schambach', first: 'melanie' }],
  ['ee421313-9b88-4ba5-a6e4-ed88738c3a5c', { name: 'James DeVito', first: 'james' }]
]);
const EVENT_TYPES = [...TRAINERS.keys()];
const MAX_CALENDLY_PAGES = 50;
const MAX_ACTIVITY_PAGES = 100;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function apiError(message, status = 500) {
  return Object.assign(new Error(message), { status });
}
function json(body, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
function errorResponse(error) {
  // Never log raw provider payloads, join URLs, API tokens or summary content.
  console.warn('Call a Trainer:', String(error?.message || 'Unknown error'));
  const status = Number(error?.status);
  return json({ success: false, error: status === 401 || status === 403 || status === 404
    ? 'Unable to access this employee'
    : 'Call a Trainer request failed. See server logs.' },
    [400, 401, 403, 404, 409].includes(status) ? status : 500);
}
function cleanEmail(value) { return String(value || '').trim().toLowerCase(); }
function cleanName(value) { return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function dateMs(value) { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : null; }
function iso(value) { const ms = dateMs(value); return ms === null ? null : new Date(ms).toISOString(); }
function uuidFromUri(value, segment) {
  try {
    const url = new URL(String(value || ''));
    if (url.origin !== 'https://api.calendly.com') return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const id = parts.at(-1)?.toLowerCase();
    if (parts.at(-2) !== segment || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id || '')) return null;
    return id;
  } catch { return null; }
}
function extractZoomId(location) {
  try {
    if (String(location?.type || '').toLowerCase() !== 'zoom') return null;
    const url = new URL(String(location?.join_url || location?.location || ''));
    if (url.protocol !== 'https:' || !/(^|\.)zoom\.us$/i.test(url.hostname)) return null;
    return url.pathname.match(/^\/j\/(\d+)\/?$/)?.[1] || null;
  } catch { return null; }
}
async function fetchJson(url, options, label, { missing = false } = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000) });
  } catch { throw apiError(label + ' network request failed'); }
  if (missing && response.status === 404) return null;
  if (!response.ok) throw apiError(label + ' request failed (HTTP ' + response.status + ')');
  try { return await response.json(); } catch { throw apiError(label + ' returned invalid JSON'); }
}
function lw(path) {
  const base = String(process.env.LW_API_URL || '').replace(/\/+$/, '');
  if (!base || !process.env.LW_TOKEN || !process.env.LW_CLIENT_ID) throw apiError('Missing LMS configuration');
  return fetchJson(base + path, { headers: {
    Authorization: 'Bearer ' + process.env.LW_TOKEN,
    'Lw-Client': process.env.LW_CLIENT_ID, Accept: 'application/json'
  } }, 'Training records');
}
function seats(response) {
  if (!Array.isArray(response?.data?.seats)) throw apiError('Unexpected seat data');
  return response.data.seats;
}
async function managerOffering(managerEmail) {
  const manager = await lw('/users/' + encodeURIComponent(managerEmail));
  if (!manager?.id || cleanEmail(manager.email) !== managerEmail) throw apiError('Manager identity not verified', 403);
  const managerTags = Array.isArray(manager.tags) ? manager.tags : [];
  if (!managerTags.includes('Sales Fix: Account Type: seat-manager') &&
      !managerTags.includes('Sales Fix: Account Type: add-seat-manager')) throw apiError('Manager permission not verified', 403);
  const offering = seats(await lw('/users/' + encodeURIComponent(manager.id) + '/seats'))[0];
  if (!offering?.id) throw apiError('Manager offering unavailable', 403);
  return offering;
}
// Team reporting uses completed-call dates only, not private summaries.
// Revalidate each archived student's active seat before returning those dates.
async function teamMetadata() {
  const managerEmail = cleanEmail((await auth0.getSession())?.user?.email);
  if (!managerEmail) throw apiError('Not authenticated', 401);
  const offering = await managerOffering(managerEmail);
  const roster = await lw('/seats/' + encodeURIComponent(offering.id) + '/users');
  if (!Array.isArray(roster?.data)) throw apiError('Invalid roster response');
  const candidates = [...new Set(roster.data.filter(user => {
    const tags = Array.isArray(user?.tags) ? user.tags : [];
    return user?.id && tags.some(tag => String(tag).includes('Student')) &&
      !tags.some(tag => String(tag).includes('seat-manager'));
  }).map(user => String(user.id)))];
  if (!candidates.length) return { records: [], partial: false };
  const result = await db.query(
    `SELECT employee_lw_id, booking_id, trainer_name, scheduled_start_at, attended_at
     FROM training_manager_call_a_trainer
     WHERE employee_lw_id = ANY($1::text[]) AND event_type_id = ANY($2::text[])
       AND attendance_status = 'completed' AND attended_at IS NOT NULL
     ORDER BY attended_at DESC`, [candidates, EVENT_TYPES]);
  const active = new Set();
  let partial = false;
  for (const id of new Set(result.rows.map(row => String(row.employee_lw_id)))) {
    try {
      const memberSeats = seats(await lw('/users/' + encodeURIComponent(id) + '/seats'));
      if (memberSeats.some(seat => String(seat.id) === String(offering.id) && seat.active === true)) active.add(id);
    } catch { partial = true; }
  }
  return { records: result.rows.filter(row => active.has(String(row.employee_lw_id))), partial };
}
// Re-check current seat membership AND the authoritative email server-side.
// Never trust email supplied by the browser or the editable dashboard state.
// The deployed manager-team route uses the manager's first offering, even if
// the manager's own membership is inactive. Student membership must be active.
async function authorize(request, employeeId, body = null, allowCron = false) {
  const secret = String(process.env.TRAINING_SNAPSHOT_CRON_SECRET || '');
  const cron = allowCron && secret && request.headers.get('authorization') === 'Bearer ' + secret;
  let managerEmail;
  if (cron) managerEmail = cleanEmail(body?.managerEmail);
  else managerEmail = cleanEmail((await auth0.getSession())?.user?.email);
  if (!managerEmail) throw apiError('Not authenticated', 401);
  const offering = await managerOffering(managerEmail);
  const [user, userSeats] = await Promise.all([
    lw('/users/' + encodeURIComponent(employeeId)),
    lw('/users/' + encodeURIComponent(employeeId) + '/seats').then(seats)
  ]);
  const tags = Array.isArray(user?.tags) ? user.tags : [];
  if (!offering?.id || String(user?.id || '') !== employeeId ||
      !tags.some(tag => String(tag).includes('Student')) ||
      tags.some(tag => String(tag).includes('seat-manager')) ||
      !userSeats.some(seat => String(seat.id) === String(offering.id) && seat.active === true)) {
    throw apiError('Employee is not on the current manager roster', 403);
  }
  const email = cleanEmail(user.email);
  if (!email || !email.includes('@')) throw apiError('Employee email unavailable');
  return { email, cron: Boolean(cron) };
}
function calendly(path, params = {}) {
  if (!process.env.CALENDLY_API_TOKEN) throw apiError('Missing Calendly configuration');
  const url = new URL('https://api.calendly.com' + path);
  Object.entries(params).forEach(([key, value]) => { if (value) url.searchParams.set(key, String(value)); });
  return fetchJson(url, { headers: { Authorization: 'Bearer ' + process.env.CALENDLY_API_TOKEN,
    Accept: 'application/json' } }, 'Calendar');
}
// Calendly organization identifiers are opaque; not all are hyphenated UUIDs.
function validOrganizationUri(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.origin === 'https://api.calendly.com' && !url.username && !url.password &&
      !url.search && !url.hash &&
      /^\/organizations\/[A-Za-z0-9._~-]+\/?$/.test(url.pathname);
  } catch { return false; }
}
let orgCache = null;
async function organization() {
  if (orgCache) return orgCache;
  const result = await calendly('/users/me');
  const org = result?.resource?.current_organization;
  if (!validOrganizationUri(org)) throw apiError('Calendar organization not verified');
  orgCache = org;
  return org;
}
async function calendarBookings(email) {
  const org = await organization();
  const found = new Map();
  const seenTokens = new Set();
  let token = null;
  let ignored = 0;
  for (let page = 0; page < MAX_CALENDLY_PAGES; page++) {
    const payload = await calendly('/scheduled_events', { organization: org, invitee_email: email,
      count: 100, sort: 'start_time:desc', page_token: token });
    if (!Array.isArray(payload?.collection)) throw apiError('Invalid calendar event collection');
    for (const event of payload.collection) {
      const type = uuidFromUri(event.event_type, 'event_types');
      if (!TRAINERS.has(type)) { ignored++; continue; }
      const id = uuidFromUri(event.uri, 'scheduled_events');
      const start = iso(event.start_time), end = iso(event.end_time);
      const trainer = TRAINERS.get(type);
      const hosts = Array.isArray(event.event_memberships) ? event.event_memberships : [];
      // If the allowed type is ever reassigned, do not import an unapproved trainer.
      if (!id || !start || !end || dateMs(end) <= dateMs(start) || hosts.length !== 1 ||
          cleanName(hosts[0].user_name) !== cleanName(trainer.name) ||
          !['active', 'canceled'].includes(event.status)) { ignored++; continue; }
      found.set(id, { id, type, trainer, start, end, bookingStatus: event.status, meetingId: extractZoomId(event.location) });
    }
    token = payload?.pagination?.next_page_token;
    if (!token) return { bookings: [...found.values()], ignored, complete: true };
    if (seenTokens.has(token)) throw apiError('Calendar pagination repeated');
    seenTokens.add(token);
  }
  return { bookings: [...found.values()], ignored, complete: false };
}
async function verifyInvitee(booking, email) {
  // Retrieve the booking's invitees, not a name-based guess or a filtered search
  // result alone. One-to-one sessions only; do not expose other attendees' summaries.
  const payload = await calendly('/scheduled_events/' + booking.id + '/invitees', { count: 100 });
  if (!Array.isArray(payload?.collection) || payload?.pagination?.next_page_token) return null;
  const all = payload.collection;
  if (all.length !== 1 || cleanEmail(all[0].email) !== email ||
      !['active', 'canceled'].includes(all[0].status)) return null;
  return all[0].status === 'canceled' || booking.bookingStatus === 'canceled' ? 'canceled' : 'active';
}
async function attendanceLogs(employeeId) {
  const found = new Map();
  let totalPages = 1;
  for (let page = 1; page <= Math.min(totalPages, MAX_ACTIVITY_PAGES); page++) {
    const data = await lw('/event-logs?user_id=' + encodeURIComponent(employeeId) + '&page=' + page);
    if (!Array.isArray(data?.data)) throw apiError('Invalid attendance event collection');
    for (const event of data.data) {
      const info = event.additional_info || {};
      if (String(event?.user?.id || '') !== employeeId || event.activity !== 'session_attended' ||
          String(info.product_id || '').toLowerCase() !== 'callatrainer') continue;
      const ms = Number(event.created) * 1000;
      if (!Number.isFinite(ms) || ms <= 0) continue;
      const label = cleanName(info.learningActivityName);
      const key = employeeId + ':' + String(event.created) + ':' + label;
      found.set(key, { key, ms, label });
    }
    const pages = Number(data?.meta?.totalPages || data?.meta?.total_pages || 1);
    if (!Number.isFinite(pages) || pages < 1) throw apiError('Invalid attendance pagination');
    totalPages = pages;
    if (!data.data.length) break;
  }
  return { logs: [...found.values()], complete: totalPages <= MAX_ACTIVITY_PAGES };
}
function attendanceCandidates(booking, logs) {
  // Observed attendance is recorded near the beginning of a call. Allow for
  // early arrivals/late attendance updates, but NEVER match by trainer alone.
  const start = dateMs(booking.start), end = dateMs(booking.end);
  return logs.filter(log => log.ms >= start - 30 * MINUTE && log.ms <= end + 2 * HOUR &&
    log.label.split(' ').includes(booking.trainer.first));
}
function matchAttendance(bookings, logs, existingRows) {
  const matched = new Map();
  const alreadyUsed = new Set(existingRows.map(row => row.attendance_event_key).filter(Boolean));
  const candidates = new Map();
  for (const booking of bookings) {
    if (booking.bookingStatus === 'canceled' || dateMs(booking.start) > Date.now()) continue;
    candidates.set(booking.id, attendanceCandidates(booking, logs).filter(log => !alreadyUsed.has(log.key)));
  }
  for (const [id, items] of candidates) {
    if (items.length !== 1) continue;
    const event = items[0];
    if ([...candidates.values()].filter(list => list.some(log => log.key === event.key)).length !== 1) continue;
    matched.set(id, event);
  }
  return matched;
}
let zoomCache = null;
async function zoomToken() {
  if (zoomCache && Date.now() < zoomCache.validUntil) return zoomCache.token;
  const { ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET } = process.env;
  if (!ZOOM_ACCOUNT_ID || !ZOOM_CLIENT_ID || !ZOOM_CLIENT_SECRET) throw apiError('Missing Zoom configuration');
  const authorization = Buffer.from(ZOOM_CLIENT_ID + ':' + ZOOM_CLIENT_SECRET).toString('base64');
  const response = await fetchJson('https://zoom.us/oauth/token', {
    method: 'POST', headers: { Authorization: 'Basic ' + authorization, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'account_credentials', account_id: ZOOM_ACCOUNT_ID })
  }, 'Meeting authentication');
  if (!response?.access_token) throw apiError('Meeting authentication returned no access token');
  zoomCache = { token: response.access_token, validUntil: Date.now() + Math.max(0, Number(response.expires_in || 3600) - 60) * 1000 };
  return zoomCache.token;
}
async function zoom(path) {
  return fetchJson('https://api.zoom.us/v2' + path, { headers: { Authorization: 'Bearer ' + await zoomToken(),
    Accept: 'application/json' } }, 'Meeting records', { missing: true });
}
function encodeMeetingUuid(uuid) {
  const encoded = encodeURIComponent(uuid);
  return uuid.startsWith('/') || uuid.includes('//') ? encodeURIComponent(encoded) : encoded;
}
function summaryText(summary) {
  if (typeof summary?.summary_content === 'string' && summary.summary_content.trim()) return summary.summary_content.trim();
  // Compatibility with older summary records. Prefer edited content when supplied.
  const edited = summary?.edited_summary || {};
  return [
    edited.summary_overview || summary?.summary_overview || '',
    typeof edited.summary_details === 'string' && edited.summary_details.trim()
      ? edited.summary_details
      : (Array.isArray(summary?.summary_details) ? summary.summary_details.map(d => '## ' + String(d.label || '') + '\n' + String(d.summary || '')).join('\n\n') : ''),
    (Array.isArray(edited.next_steps) && edited.next_steps.length ? edited.next_steps : summary?.next_steps || []).map(s => '- ' + String(s)).join('\n')
  ].filter(Boolean).join('\n\n').trim();
}
async function getMeetingSummary(booking) {
  if (!booking.meetingId) return { outcome: 'no_meeting_id' };
  const instances = await zoom('/past_meetings/' + booking.meetingId + '/instances');
  if (!instances) return { outcome: 'not_available' };
  if (!Array.isArray(instances.meetings)) throw apiError('Invalid meeting instances');
  const expected = dateMs(booking.start);
  const near = instances.meetings.filter(m => m.uuid && dateMs(m.start_time) !== null &&
    Math.abs(dateMs(m.start_time) - expected) <= 2 * HOUR);
  if (near.length !== 1) return { outcome: near.length ? 'ambiguous' : 'not_available' };
  const uuid = String(near[0].uuid);
  const summary = await zoom('/meetings/' + encodeMeetingUuid(uuid) + '/meeting_summary');
  if (!summary) return { outcome: 'not_available' };
  if (String(summary.meeting_id) !== booking.meetingId || summary.meeting_uuid !== uuid ||
      dateMs(summary.meeting_start_time) === null ||
      Math.abs(dateMs(summary.meeting_start_time) - expected) > 2 * HOUR) return { outcome: 'mismatch' };
  const content = summaryText(summary);
  if (!content) return { outcome: 'not_available' };
  return { outcome: 'saved', uuid, content, started: iso(summary.meeting_start_time),
    ended: iso(summary.meeting_end_time), created: iso(summary.summary_created_time) };
}
async function archiveRows(employeeId) {
  const result = await db.query(
    `SELECT booking_id, event_type_id, trainer_name, scheduled_start_at, scheduled_end_at,
             booking_status, attendance_status, attended_at, attendance_event_key, zoom_meeting_id,
             meeting_start_at, meeting_end_at, summary_text, summary_created_at, first_saved_at, last_synced_at
      FROM training_manager_call_a_trainer
      WHERE employee_lw_id = $1 AND event_type_id = ANY($2::text[])
      ORDER BY scheduled_start_at DESC`, [employeeId, EVENT_TYPES]);
  return result.rows;
}
function publicRows(rows) {
  return rows.map(({ attendance_event_key, zoom_meeting_id, ...row }) => row);
}
async function saveBooking(employeeId, booking, previous, attendance, summary) {
  const attendedAt = previous?.attended_at || (attendance ? new Date(attendance.ms).toISOString() : null);
  const attendedKey = previous?.attendance_event_key || attendance?.key || null;
  const status = attendedAt ? 'completed' : booking.bookingStatus === 'canceled' ? 'canceled' :
    dateMs(booking.start) > Date.now() ? 'scheduled' : 'attendance_unverified';
  const result = await db.query(
    `INSERT INTO training_manager_call_a_trainer
      (booking_id, employee_lw_id, event_type_id, trainer_name, scheduled_start_at, scheduled_end_at,
       booking_status, attendance_status, attended_at, attendance_event_key, zoom_meeting_id, zoom_meeting_uuid,
       meeting_start_at, meeting_end_at, summary_text, summary_created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (booking_id) DO UPDATE SET
        trainer_name = EXCLUDED.trainer_name,
        scheduled_start_at = EXCLUDED.scheduled_start_at,
        scheduled_end_at = EXCLUDED.scheduled_end_at,
        booking_status = EXCLUDED.booking_status,
        attendance_status = CASE WHEN training_manager_call_a_trainer.attended_at IS NOT NULL THEN 'completed' ELSE EXCLUDED.attendance_status END,
        attended_at = COALESCE(training_manager_call_a_trainer.attended_at, EXCLUDED.attended_at),
        attendance_event_key = COALESCE(training_manager_call_a_trainer.attendance_event_key, EXCLUDED.attendance_event_key),
        zoom_meeting_id = COALESCE(training_manager_call_a_trainer.zoom_meeting_id, EXCLUDED.zoom_meeting_id),
        zoom_meeting_uuid = COALESCE(training_manager_call_a_trainer.zoom_meeting_uuid, EXCLUDED.zoom_meeting_uuid),
        meeting_start_at = COALESCE(training_manager_call_a_trainer.meeting_start_at, EXCLUDED.meeting_start_at),
        meeting_end_at = COALESCE(training_manager_call_a_trainer.meeting_end_at, EXCLUDED.meeting_end_at),
        summary_text = COALESCE(training_manager_call_a_trainer.summary_text, EXCLUDED.summary_text),
        summary_created_at = COALESCE(training_manager_call_a_trainer.summary_created_at, EXCLUDED.summary_created_at),
        last_synced_at = NOW()
      WHERE training_manager_call_a_trainer.employee_lw_id = EXCLUDED.employee_lw_id
        AND training_manager_call_a_trainer.event_type_id = EXCLUDED.event_type_id
      RETURNING booking_id`,
    [booking.id, employeeId, booking.type, booking.trainer.name, booking.start, booking.end,
     booking.bookingStatus, status, attendedAt, attendedKey, booking.meetingId,
     summary?.uuid || null, summary?.started || null, summary?.ended || null, summary?.content || null, summary?.created || null]);
  return result.rowCount === 1;
}
export async function GET(request) {
  try {
    const params = new URL(request.url).searchParams;
    if (params.get('scope') === 'team') {
      const metadata = await teamMetadata();
      return json({ success: true, ...metadata });
    }
    const employeeId = String(params.get('employeeId') || '').trim();
    if (!employeeId) return json({ success: false, error: 'employeeId is required' }, 400);
    await authorize(request, employeeId);
    const rows = await archiveRows(employeeId);
    return json({ success: true, employeeId, archivedCount: rows.length, appointments: publicRows(rows) });
  } catch (error) { return errorResponse(error); }
}
// v61 auto-setup: initialize this one additive archive only after an authorized
// POST, so a free Render service does not need Shell or an external SQL client.
// Keep a single promise per Node process and allow retry if setup fails.
let archiveSetupPromise = null;
async function ensureArchiveReady() {
  if (!archiveSetupPromise) {
    archiveSetupPromise = (async () => {
      const check = await db.query(
        `SELECT to_regclass('training_manager_state') IS NOT NULL AS training_manager_exists,
          to_regclass('training_manager_call_a_trainer') IS NOT NULL AS archive_exists,
          to_regclass('training_manager_call_a_trainer_employee_idx') IS NOT NULL AS archive_index_exists`
      );
      const schema = check.rows[0];
      if (schema?.training_manager_exists !== true) {
        throw apiError('Archive setup stopped: existing Training Manager table not found');
      }
      // Each query is independently atomic and idempotent. No existing records
      // are modified; the next authorized request can retry a partial setup.
      if (schema.archive_exists !== true) {
        await db.query(`CREATE TABLE IF NOT EXISTS training_manager_call_a_trainer (
    booking_id text PRIMARY KEY,
    employee_lw_id text NOT NULL,
    event_type_id text NOT NULL,
    trainer_name text NOT NULL,
    scheduled_start_at timestamptz NOT NULL,
    scheduled_end_at timestamptz NOT NULL,
    booking_status text NOT NULL CHECK (booking_status IN ('active','canceled')),
    attendance_status text NOT NULL CHECK (attendance_status IN ('scheduled','completed','canceled','attendance_unverified')),
    attended_at timestamptz,
    attendance_event_key text UNIQUE,
    zoom_meeting_id text,
    zoom_meeting_uuid text,
    meeting_start_at timestamptz,
    meeting_end_at timestamptz,
    summary_text text,
    summary_created_at timestamptz,
    first_saved_at timestamptz NOT NULL DEFAULT NOW(),
    last_synced_at timestamptz NOT NULL DEFAULT NOW(),
    CHECK (scheduled_end_at > scheduled_start_at)
);`);
      }
      if (schema.archive_index_exists !== true) {
        await db.query(`CREATE INDEX IF NOT EXISTS training_manager_call_a_trainer_employee_idx
  ON training_manager_call_a_trainer (employee_lw_id, scheduled_start_at DESC);`);
      }
      console.info('Call a Trainer: archive table and index ready');
      return true;
    })().catch(error => {
      // PostgreSQL code is safe diagnostic information. Avoid raw driver details.
      const code = typeof error?.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code) ? ' (' + error.code + ')' : '';
      archiveSetupPromise = null;
      if (error?.message === 'Archive setup stopped: existing Training Manager table not found') throw error;
      throw apiError('Call a Trainer archive setup failed' + code + '; check database permissions');
    });
  }
  return archiveSetupPromise;
}

export async function POST(request) {
  try {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, error: 'JSON body required' }, 400); }
    const employeeId = String(body?.employeeId || '').trim();
    if (!employeeId) return json({ success: false, error: 'employeeId is required' }, 400);
    const access = await authorize(request, employeeId, body, true);
    await ensureArchiveReady();
    const existing = await archiveRows(employeeId);
    const previous = new Map(existing.map(row => [row.booking_id, row]));
    const calendar = await calendarBookings(access.email);
    const warnings = [];
    if (!calendar.complete) warnings.push('Calendar pagination limit reached');
    const bookings = [];
    let inviteeSkipped = 0;
    for (const booking of calendar.bookings) {
      try {
        // Do not attach new content to a booking whose identity/meeting has changed.
        const old = previous.get(booking.id);
        if (old && old.zoom_meeting_id && booking.meetingId && old.zoom_meeting_id !== booking.meetingId) {
          warnings.push('Existing booking meeting ID changed'); continue;
        }
        const verifiedStatus = await verifyInvitee(booking, access.email);
        if (!verifiedStatus) { inviteeSkipped++; continue; }
        bookings.push({ ...booking, bookingStatus: verifiedStatus });
      } catch (error) { warnings.push('Invitee verification failed'); }
    }
    let logs = { logs: [], complete: true };
    const needsAttendance = bookings.some(b => b.bookingStatus === 'active' && dateMs(b.start) <= Date.now() && !previous.get(b.id)?.attended_at);
    if (needsAttendance) {
      try { logs = await attendanceLogs(employeeId); if (!logs.complete) warnings.push('Attendance pagination limit reached'); }
      catch { logs = { logs: [], complete: false }; warnings.push('Attendance lookup failed'); }
    }
    const matches = calendar.complete && logs.complete
      ? matchAttendance(bookings.filter(b => !previous.get(b.id)?.attended_at), logs.logs, existing)
      : new Map();
    let processed = 0, summariesSaved = 0, summaryPending = 0, summaryFailures = 0;
    for (const booking of bookings) {
      const old = previous.get(booking.id);
      const attendance = matches.get(booking.id);
      let summary = null;
      // Only fetch summaries for positively matched attendance. A host starting
      // their meeting alone is NOT proof that the advisor attended.
      if ((old?.attended_at || attendance) && !old?.summary_text && booking.bookingStatus === 'active' &&
          dateMs(booking.end) <= Date.now()) {
        try {
          const found = await getMeetingSummary(booking);
          if (found.outcome === 'saved') summary = found;
          else if (['ambiguous', 'mismatch'].includes(found.outcome)) {
            summaryFailures++; warnings.push('Meeting summary identity could not be verified');
          } else summaryPending++;
        } catch { summaryFailures++; warnings.push('Meeting summary request failed'); }
      }
      try {
        if (await saveBooking(employeeId, booking, old, attendance, summary)) {
          processed++; if (summary) summariesSaved++;
        } else warnings.push('Booking already linked to a different record');
      } catch { warnings.push('Archive save failed'); }
    }
    const rows = await archiveRows(employeeId);
    // POST returns counts only, including for cron; authorized GET exposes history.
    return json({
      success: true, archiveReady: true, employeeId, approvedBookings: calendar.bookings.length,
      ignoredBookings: calendar.ignored, inviteeSkipped, processed, summariesSaved, summaryPending, summaryFailures,
      archivedCount: rows.length, completedCount: rows.filter(r => r.attendance_status === 'completed').length,
      scheduledCount: rows.filter(r => r.attendance_status === 'scheduled').length,
      unverifiedCount: rows.filter(r => r.attendance_status === 'attendance_unverified').length,
      canceledCount: rows.filter(r => r.attendance_status === 'canceled').length,
      summariesAvailable: rows.filter(r => Boolean(r.summary_text)).length,
      partial: warnings.length > 0, warnings: [...new Set(warnings)]
    });
  } catch (error) { return errorResponse(error); }
}
