// netlify/functions/publish-day-background.mjs
//
// Puts a day's results on the websites, as a Netlify BACKGROUND function.
//
// Why background: a normal function is stopped after 10 seconds. A website
// push talks to two outside servers, and when either is slow or down the push
// ran out of time, so draws were left unsent ("time limit reached") and an
// unreachable site could starve the other one. A background function may run
// for up to 15 minutes, so every draw gets its full chance, with retries.
//
// Netlify answers the caller with 202 at once; the outcome is written to the
// blast_runs row, which the app's progress bar is already watching.
//
// Body: { runId, drawDate, force?, thenEmail? }
//   thenEmail  start the email (send-blast-slice) once the websites are done,
//              so "websites, then email" keeps its order.
//
// Safe to call twice: it only acts on a run whose website stage has not
// finished, and it only ever sends what is already stored in the app.

import { createClient } from '@supabase/supabase-js';
import { publishDay } from './lib/publishDay.mjs';

const RETRYING = 'Trying again automatically';
// About five minutes in all, well inside the 15 a background function may run.
const RETRY_WAITS_MS = (process.env.PUBLISH_RETRY_WAITS_MS || '15000,40000,60000,60000')
  .split(',').map(Number).filter((n) => n >= 0);

export default async (request) => {
  let runId = null;
  let admin = null;
  let emailToo = false;
  try {
    await run(request, (id, a, e) => { runId = id; admin = a; emailToo = e; });
  } catch (e) {
    // Never leave the app waiting on a run that died: record why, and finish it.
    console.error('publish-day-background failed', e);
    if (runId && admin) {
      await admin.from('blast_runs').update({
        website_sent: 0, website_failed: 1,
        website_note: `The background publish stopped with an error: ${String(e?.message || e).slice(0, 300)}`,
        website_done_at: new Date().toISOString(),
        // With an email still to go, leave the status alone: marking the run
        // complete would stop the email. blast-resume restarts it if needed.
        ...(emailToo ? {} : { status: 'complete', finished_at: new Date().toISOString() }),
      }).eq('id', runId).then(() => {}, () => {});
    }
  }
};

async function run(request, register) {
  let body;
  try { body = await request.json(); } catch { console.error('publish-day-background: no JSON body'); return; }
  const { runId, drawDate, force = false, thenEmail = false } = body || {};
  if (!runId || !drawDate) { console.error('publish-day-background: runId/drawDate missing'); return; }

  const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } });
  register(runId, admin, thenEmail);

  const { data: run, error: readErr } = await admin.from('blast_runs')
    .select('id, status, draw_date, website_done_at').eq('id', runId).single();
  if (readErr) throw new Error(`could not read the run: ${readErr.message}`);
  if (!run || run.website_done_at || run.status === 'complete' || run.status === 'failed') return;
  if (String(run.draw_date).slice(0, 10) !== drawDate) throw new Error(`run is for ${run.draw_date}, asked for ${drawDate}`);

  // Handshake: tells send-blast this background run really started. If this
  // mark never appears, send-blast does the push itself instead.
  await admin.from('blast_runs').update({ website_note: 'Started in the background.' }).eq('id', runId);
  console.log(`publish-day-background: run ${runId} ${drawDate} started`);

  const attempt = async (opts) => {
    try { return await publishDay(admin, drawDate, { ...opts, patient: true }); }
    catch (e) { return { sent: 0, failed: 1, unchanged: 0, passing: 0, errors: [e.message], incomplete: [] }; }
  };
  // `retrying` keeps the wording the progress panel looks for (src/lib/api.js).
  const record = async (w, retrying) => {
    const note = [
      ...(retrying ? [RETRYING] : []),
      ...(w.incomplete || []).map((x) => `Not sent: ${x}`),
      ...(w.errors || []),
    ].join(' | ') || null;
    const update = {
      website_sent: w.sent ?? 0,
      website_failed: w.failed ?? 0,
      website_note: note,
      website_done_at: new Date().toISOString(),
    };
    // Column added by 13_background_publish.sql; tolerate it being absent.
    const { error } = await admin.from('blast_runs')
      .update({ ...update, website_unchanged: w.unchanged ?? 0 }).eq('id', runId);
    if (error) await admin.from('blast_runs').update(update).eq('id', runId);
  };

  let website = await attempt({ force });
  await record(website, website.passing > 0);

  // The email never waits for the retries: media houses get it on time.
  if (thenEmail) await startEmail(request, runId, drawDate);

  /* AUTOMATIC RETRIES.
     WordPress is sometimes too slow to answer. Results used to stay
     unpublished until someone pressed send a second time. Now the same push
     is repeated here. Only draws the sites do not hold yet are sent. */
  const first = website;
  let sentSoFar = website.sent ?? 0;
  for (let i = 0; i < RETRY_WAITS_MS.length && website.passing > 0; i++) {
    await new Promise((r) => setTimeout(r, RETRY_WAITS_MS[i]));
    const again = await attempt({ force });   // without force, skips what got through
    sentSoFar = force ? (again.sent ?? 0) : sentSoFar + (again.sent ?? 0);
    website = { ...again, sent: sentSoFar, unchanged: first.unchanged ?? 0 };
    console.log(`publish-day-background: run ${runId} retry ${i + 1}: ${again.sent} sent, ${again.failed} failed`);
    await record(website, website.passing > 0 && i < RETRY_WAITS_MS.length - 1);
  }

  if (!thenEmail) {
    await admin.from('blast_runs').update({
      status: 'complete', finished_at: new Date().toISOString(),
    }).eq('id', runId);
  }
}

async function startEmail(request, runId, drawDate) {
  const base = process.env.URL || new URL(request.url).origin;
  try {
    await fetch(`${base}/api/send-blast-slice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId, drawDate }),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* the slice runs on server-side even if this wait is cut short */ }
}
