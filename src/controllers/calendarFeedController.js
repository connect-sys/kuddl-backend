// Partner calendar subscription feed (auto-sync to Google / Apple Calendar).
//
// Two endpoints:
//   GET /api/partner/calendar/feed-url            (auth'd) -> { url } the partner subscribes with
//   GET /api/partner/calendar/:providerId/feed.ics?token=...   (public, token-gated) -> text/calendar
//
// The feed URL carries a per-provider HMAC token (derived from JWT_SECRET) so it
// is unguessable and needs no login — calendar apps poll it directly and pick up
// new/changed bookings automatically.

import { addCorsHeaders } from '../utils/cors.js';
import { verifyToken } from '../middleware/auth.js';

const enc = new TextEncoder();

// Per-provider feed token = first 32 hex of HMAC-SHA256("calfeed:<id>", JWT_SECRET).
async function feedToken(providerId, secret) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(secret || 'kuddl')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`calfeed:${providerId}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// Date -> iCalendar UTC stamp (20261129T103000Z)
function icsStamp(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}
function icsEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

// GET /api/partner/calendar/feed-url  — returns the subscribe URL for the logged-in partner.
export async function getCalendarFeedUrl(request, env) {
  try {
    const user = await verifyToken(request, env);
    const providerId = user?.id || user?.userId;
    if (!providerId) {
      return addCorsHeaders(new Response(JSON.stringify({ success: false, message: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
    }
    const token = await feedToken(providerId, env.JWT_SECRET);
    const origin = new URL(request.url).origin;
    const url = `${origin}/api/partner/calendar/${encodeURIComponent(providerId)}/feed.ics?token=${token}`;
    return addCorsHeaders(new Response(JSON.stringify({ success: true, url }), { headers: { 'Content-Type': 'application/json' } }));
  } catch (error) {
    console.error('getCalendarFeedUrl error:', error);
    return addCorsHeaders(new Response(JSON.stringify({ success: false, message: error.message }), { status: 500, headers: { 'Content-Type': 'application/json' } }));
  }
}

// GET /api/partner/calendar/:providerId/feed.ics?token=...  — the subscribable calendar.
export async function getCalendarFeed(request, env) {
  try {
    const url = new URL(request.url);
    const parts = url.pathname.split('/');            // ['', 'api','partner','calendar','<id>','feed.ics']
    const providerId = decodeURIComponent(parts[4] || '');
    const token = url.searchParams.get('token') || '';

    if (!providerId || token !== (await feedToken(providerId, env.JWT_SECRET))) {
      return new Response('Invalid or missing token', { status: 403, headers: { 'Content-Type': 'text/plain' } });
    }

    const bookings = await env.KUDDL_DB.prepare(`
      SELECT b.*, s.name as service_name,
             COALESCE(p.full_name, p.fullname, '') as parent_name, p.phone as parent_phone
      FROM bookings b
      LEFT JOIN services s ON b.service_id = s.id
      LEFT JOIN parents p ON b.parent_id = p.id
      WHERE b.provider_id = ?
        AND b.status IN ('confirmed', 'pending', 'in_progress', 'completed')
      ORDER BY b.booking_date ASC, b.start_time ASC
    `).bind(providerId).all();

    const now = icsStamp(new Date());
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Kuddl//Partner Bookings//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:Kuddl Bookings',
      'X-WR-TIMEZONE:Asia/Kolkata',
      'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
      'X-PUBLISHED-TTL:PT1H',
    ];

    for (const b of (bookings.results || [])) {
      const date = b.booking_date;
      const st = (b.start_time || '09:00').slice(0, 5);
      const et = (b.end_time || '').slice(0, 5);
      // Bookings are stored in IST — build a correct UTC instant with the +05:30 offset.
      const start = new Date(`${date}T${st}:00+05:30`);
      if (isNaN(start.getTime())) continue;
      let end = et ? new Date(`${date}T${et}:00+05:30`) : null;
      if (!end || isNaN(end.getTime()) || end <= start) end = new Date(start.getTime() + 60 * 60 * 1000);

      let details = {};
      try { details = JSON.parse(b.special_requests || '{}'); } catch (e) { details = {}; }
      const customer = b.parent_name || details.name || 'Customer';
      const phone = b.parent_phone || details.phone || '';
      const service = b.service_name || 'Service';
      const statusMap = { confirmed: 'CONFIRMED', pending: 'TENTATIVE', in_progress: 'CONFIRMED', completed: 'CONFIRMED', cancelled: 'CANCELLED' };

      lines.push(
        'BEGIN:VEVENT',
        `UID:${b.id}@kuddlkin.co`,
        `DTSTAMP:${now}`,
        `DTSTART:${icsStamp(start)}`,
        `DTEND:${icsStamp(end)}`,
        `SUMMARY:${icsEscape(`${service} — ${customer}`)}`,
        `DESCRIPTION:${icsEscape([`Parent: ${customer}`, phone && phone !== 'N/A' ? `Phone: ${phone}` : '', `Service: ${service}`, 'Booked on Kuddl'].filter(Boolean).join('\n'))}`,
        `STATUS:${statusMap[(b.status || '').toLowerCase()] || 'CONFIRMED'}`,
        'END:VEVENT',
      );
    }

    lines.push('END:VCALENDAR');

    return new Response(lines.join('\r\n'), {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="kuddl-bookings.ics"',
        'Cache-Control': 'public, max-age=1800',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (error) {
    console.error('getCalendarFeed error:', error);
    return new Response('Failed to build calendar feed', { status: 500, headers: { 'Content-Type': 'text/plain' } });
  }
}
