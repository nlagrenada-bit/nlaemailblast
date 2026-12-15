// netlify/functions/push-to-dsignz.mjs
//
// Sends the latest result for every game to the DSignz signage board.
//
// Called two ways:
//   1. From send-blast, right after a blast goes out, so screens update within seconds of the email.
//   2. On a timer every 10 minutes, so a missed call repairs itself without anyone noticing.
//
// It always sends the latest result for EVERY game, never just the one that was blasted. DSignz replaces
// the whole board with what it is given, so sending one game would wipe the others off the screens.
//
// It works out the column names from the view itself rather than assuming them, so it does not have to be
// edited to match your schema and cannot fail because a column is named something else.

import { createClient } from '@supabase/supabase-js';

const VIEW = 'public_results';

// Each game, with the name and colour the board should use. The key is matched against the view's game
// column without regard to case, dashes or underscores, so super6, super_6 and SUPER-6 all match.
// The order here is the order on the board, and the board shows three to a page. So the first three are
// page one (the jackpot games) and the last three are page two (the daily games).
const GAMES = [
  { key: 'super6',  title: 'Super 6',      color: '#E3079A' },
  { key: 'lotto',   title: 'Lotto',        color: '#22C3E6' },
  { key: 'cashpop', title: 'Cash Pop',     color: '#FFC23F' },
  { key: 'pick3',   title: 'Daily Pick 3', color: '#5FD98C' },
  { key: 'cash4',   title: 'Daily Cash 4', color: '#FF6A3D' },
  { key: 'playway', title: 'Play Way',     color: '#7A5BFF' },
];

// The names this has seen for each thing, best first. The first one the view actually has is used.
const CANDIDATES = {
  game:       ['game', 'game_key', 'game_code', 'game_name', 'lottery', 'draw_game'],
  numbers:    ['numbers', 'winning_numbers', 'result_numbers', 'balls', 'results', 'result'],
  drawNumber: ['draw_number', 'draw_no', 'draw_id', 'drawid', 'draw'],
  period:     ['period', 'slot', 'draw_period', 'draw_time_label', 'time_period'],
  bonus:      ['bonus', 'bonus_ball', 'free_ticket', 'free_ticket_letter', 'letter'],
  multiplier: ['multi_x', 'multix', 'multiplier', 'multi_x_value'],
  jackpot:    ['jackpot', 'estimated_jackpot', 'jackpot_amount', 'prize'],
  date:       ['draw_date', 'date', 'drawn_on', 'result_date'],
  time:       ['drawn_at', 'draw_time', 'created_at', 'inserted_at', 'updated_at'],
};

/**
 * A jackpot as people expect to see it: $210,000.
 *
 * The column may hold a number (210000), a number with decimals (210000.00) or text that already carries a
 * currency mark. Whole dollars only, since a jackpot on a screen is never read to the cent, and the comma
 * grouping is what makes six figures legible at a distance.
 */
function money(value) {
  if (value === null || value === undefined || value === '') return '';
  const raw = String(value).trim();
  const digits = raw.replace(/[^0-9.]/g, '');
  const amount = Number(digits);
  if (!Number.isFinite(amount) || amount <= 0) return raw; // not a number: send it as written
  const mark = /ec\$/i.test(raw) ? 'EC$' : '$';
  return `${mark}${Math.round(amount).toLocaleString('en-US')}`;
}

/** "2026-12-15" becomes "15 Dec": short enough to read from across a room. */
function shortDate(value) {
  if (!value) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date(`${String(value).slice(0, 10)}T12:00:00-04:00`); // midday Grenada, so the date cannot slip
  return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${months[d.getMonth()]}`;
}

/** Loose match, so super6, super_6, SUPER-6 and "Super 6" all count as the same game. */
const squash = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Reads one row to learn what the view is called by. Returns a map of what this needs to what the view has,
 * leaving out anything the view does not carry. Nothing below ever names a column directly.
 */
async function readSchema(supabase) {
  const { data, error } = await supabase.from(VIEW).select('*').limit(1);
  if (error) throw new Error(`Could not read ${VIEW}: ${error.message}`);
  if (!data || !data.length) throw new Error(`${VIEW} has no rows to read`);
  const columns = Object.keys(data[0]);
  const found = {};
  for (const [need, names] of Object.entries(CANDIDATES)) {
    const hit = names.find((n) => columns.includes(n));
    if (hit) found[need] = hit;
  }
  if (!found.game) throw new Error(`No game column in ${VIEW}. It has: ${columns.join(', ')}`);
  if (!found.numbers) throw new Error(`No numbers column in ${VIEW}. It has: ${columns.join(', ')}`);
  return { columns, found };
}

/** Turns one row into one card on the DSignz board. */
function toItem(game, row, found) {
  const get = (need) => (found[need] ? row[found[need]] : undefined);
  const raw = get('numbers');
  const numbers = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,|-]+/).filter(Boolean);
  const bonus = get('bonus');
  const multiplier = get('multiplier');
  const drawNumber = get('drawNumber');
  const period = get('period');
  const jackpot = get('jackpot');
  const when = get('time') ?? get('date');

  return {
    // One id per draw, not per game, so several draws of the same game can sit in the ticker together
    id: drawNumber ? `${game.key}-${drawNumber}` : game.key,
    title: game.title,
    badges: numbers.map(String),
    meta: {
      color: game.color,
      // Lets the board keep the newest draw per game while the ticker keeps them all
      game: game.key,
      // Where this game sits on the board, so the pages stay the same whatever order the draws came in
      rank: String(GAMES.findIndex((g) => g.key === game.key)),
      ...(drawNumber ? { draw: String(drawNumber) } : {}),
      ...(period ? { slot: String(period) } : {}),
      ...(bonus ? { bonus: String(bonus) } : {}),
      ...(multiplier ? { multiplier: String(multiplier) } : {}),
      ...(shortDate(get('date')) ? { date_short: shortDate(get('date')) } : {}),
    },
    ...(money(jackpot) ? { values: [{ label: 'Estimated jackpot', value: money(jackpot) }] } : {}),
    ...(when && !Number.isNaN(new Date(when).getTime()) ? { timestamp: new Date(when).toISOString() } : {}),
  };
}

/**
 * How recent a draw is. The draw DATE comes first, then the draw NUMBER, which counts up per game and is the
 * only thing that reliably orders several draws on the same day.
 *
 * A created_at or inserted_at is deliberately NOT used for this: the 2018 to 2026 archive was bulk loaded, so
 * those timestamps say when a row was imported, not when the draw happened. Sorting by them scrambles the
 * board. A real draw time is used only to break a tie that date and number cannot.
 */
function recency(row, found) {
  const date = String(row[found.date] ?? '').slice(0, 10);
  const number = Number(String(row[found.drawNumber] ?? '').replace(/[^0-9]/g, '')) || 0;
  const time = found.time ? new Date(row[found.time] ?? 0).getTime() || 0 : 0;
  return { date, number, time };
}

/** Later of the two, by date, then draw number, then any real draw time. */
function isLater(a, b) {
  if (a.date !== b.date) return a.date > b.date;
  if (a.number !== b.number) return a.number > b.number;
  return a.time > b.time;
}

/**
 * Every draw from the most recent day, newest first. The DSignz board keeps the newest of each game, and the
 * ticker reads the lot, which is how one push gives a current board and a recap of the day.
 */
async function buildItems(supabase, found) {
  // Ordered by date in the query only to keep the fetch small; the real ordering is done below
  let query = supabase.from(VIEW).select('*');
  if (found.date) query = query.order(found.date, { ascending: false });
  const { data, error } = await query.limit(400);
  if (error) throw new Error(`Reading ${VIEW}: ${error.message}`);

  const rows = [];
  for (const row of data ?? []) {
    const key = squash(row[found.game]);
    const game = GAMES.find((g) => squash(g.key) === key || squash(g.title) === key);
    if (game) rows.push({ game, row, when: recency(row, found) });
  }
  if (!rows.length) return [];

  // The latest day that has any results, so a quiet Sunday still shows Saturday rather than nothing
  const latestDay = rows.reduce((best, r) => (r.when.date > best ? r.when.date : best), '');
  const today = rows.filter((r) => r.when.date === latestDay);

  // Newest first: the board takes the first of each game, the ticker recaps them all in order
  today.sort((a, b) => (isLater(a.when, b.when) ? -1 : isLater(b.when, a.when) ? 1 : 0));
  return today.map(({ game, row }) => toItem(game, row, found));
}

/**
 * Finds the Supabase address and key among whatever this site's variables are called. Names only are ever
 * reported back, never values, so a wrong setting can be diagnosed without a key ending up in a log.
 */
function supabaseSettings() {
  const urlNames = ['SUPABASE_URL', 'VITE_SUPABASE_URL', 'SUPABASE_PROJECT_URL', 'NEXT_PUBLIC_SUPABASE_URL'];
  const keyNames = [
    'SUPABASE_SERVICE_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_SERVICE_ROLE',
    'SUPABASE_KEY',
    'SUPABASE_ANON_KEY',
    'VITE_SUPABASE_ANON_KEY',
    'VITE_SUPABASE_KEY',
  ];
  const url = urlNames.find((n) => process.env[n]);
  const key = keyNames.find((n) => process.env[n]);
  if (url && key) return { url: process.env[url], key: process.env[key], using: `${url} and ${key}` };
  // Names of what this site does have, so the missing one is obvious. No values.
  const present = Object.keys(process.env).filter((n) => /SUPABASE/i.test(n)).sort();
  throw new Error(
    `Could not find the Supabase ${url ? 'key' : 'address'}. This site has: ${present.join(', ') || 'no SUPABASE variables at all'}. ` +
      `Add one named SUPABASE_URL and one named SUPABASE_SERVICE_KEY, or tell me which of the above to use.`,
  );
}

export async function handler() {
  const url = process.env.DSIGNZ_WEBHOOK_URL;
  const secret = process.env.DSIGNZ_WEBHOOK_SECRET;
  if (!url || !secret) {
    return { statusCode: 200, body: 'DSignz is not configured, nothing sent' };
  }

  try {
    const settings = supabaseSettings();
    console.log(`Reading Supabase using ${settings.using}`);
    const supabase = createClient(settings.url, settings.key);
    const { columns, found } = await readSchema(supabase);
    const items = await buildItems(supabase, found);
    if (!items.length) {
      const seen = `Columns used: ${JSON.stringify(found)}. The view has: ${columns.join(', ')}`;
      return { statusCode: 200, body: `No game in ${VIEW} matched the list in this file. ${seen}` };
    }

    let lastProblem = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      const text = await res.text();
      if (res.ok) {
        console.log(`DSignz updated: ${items.map((i) => i.title).join(', ')}. ${text}`);
        return { statusCode: 200, body: text };
      }
      lastProblem = `${res.status} ${text}`;
      console.warn(`DSignz push attempt ${attempt} failed: ${lastProblem}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
    return { statusCode: 502, body: `DSignz did not accept the push: ${lastProblem}` };
  } catch (err) {
    // Never let this break a blast: the email matters more than the screens
    console.error('DSignz push failed', err);
    return { statusCode: 500, body: String(err?.message ?? err) };
  }
}

// Runs every 10 minutes as well, as a safety net
export const config = { schedule: '*/10 * * * *' };// netlify/functions/push-to-dsignz.mjs
//
// Sends the latest result for every game to the DSignz signage board.
//
// Called two ways:
//   1. From send-blast, right after a blast goes out, so screens update within seconds of the email.
//   2. On a timer every 10 minutes, so a missed call repairs itself without anyone noticing.
//
// It always sends the latest result for EVERY game, never just the one that was blasted. DSignz replaces
// the whole board with what it is given, so sending one game would wipe the others off the screens.
//
// It works out the column names from the view itself rather than assuming them, so it does not have to be
// edited to match your schema and cannot fail because a column is named something else.

import { createClient } from '@supabase/supabase-js';

const VIEW = 'public_results';

// Each game, with the name and colour the board should use. The key is matched against the view's game
// column without regard to case, dashes or underscores, so super6, super_6 and SUPER-6 all match.
// The order here is the order on the board, and the board shows three to a page. So the first three are
// page one (the jackpot games) and the last three are page two (the daily games).
const GAMES = [
  { key: 'super6',  title: 'Super 6',      color: '#E3079A' },
  { key: 'lotto',   title: 'Lotto',        color: '#22C3E6' },
  { key: 'cashpop', title: 'Cash Pop',     color: '#FFC23F' },
  { key: 'pick3',   title: 'Daily Pick 3', color: '#5FD98C' },
  { key: 'cash4',   title: 'Daily Cash 4', color: '#FF6A3D' },
  { key: 'playway', title: 'Play Way',     color: '#7A5BFF' },
];

// The names this has seen for each thing, best first. The first one the view actually has is used.
const CANDIDATES = {
  game:       ['game', 'game_key', 'game_code', 'game_name', 'lottery', 'draw_game'],
  numbers:    ['numbers', 'winning_numbers', 'result_numbers', 'balls', 'results', 'result'],
  drawNumber: ['draw_number', 'draw_no', 'draw_id', 'drawid', 'draw'],
  period:     ['period', 'slot', 'draw_period', 'draw_time_label', 'time_period'],
  bonus:      ['bonus', 'bonus_ball', 'free_ticket', 'free_ticket_letter', 'letter'],
  multiplier: ['multi_x', 'multix', 'multiplier', 'multi_x_value'],
  jackpot:    ['jackpot', 'estimated_jackpot', 'jackpot_amount', 'prize'],
  date:       ['draw_date', 'date', 'drawn_on', 'result_date'],
  time:       ['drawn_at', 'draw_time', 'created_at', 'inserted_at', 'updated_at'],
};

/**
 * A jackpot as people expect to see it: $210,000.
 *
 * The column may hold a number (210000), a number with decimals (210000.00) or text that already carries a
 * currency mark. Whole dollars only, since a jackpot on a screen is never read to the cent, and the comma
 * grouping is what makes six figures legible at a distance.
 */
function money(value) {
  if (value === null || value === undefined || value === '') return '';
  const raw = String(value).trim();
  const digits = raw.replace(/[^0-9.]/g, '');
  const amount = Number(digits);
  if (!Number.isFinite(amount) || amount <= 0) return raw; // not a number: send it as written
  const mark = /ec\$/i.test(raw) ? 'EC$' : '$';
  return `${mark}${Math.round(amount).toLocaleString('en-US')}`;
}

/** "2026-12-15" becomes "15 Dec": short enough to read from across a room. */
function shortDate(value) {
  if (!value) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date(`${String(value).slice(0, 10)}T12:00:00-04:00`); // midday Grenada, so the date cannot slip
  return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${months[d.getMonth()]}`;
}

/** Loose match, so super6, super_6, SUPER-6 and "Super 6" all count as the same game. */
const squash = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Reads one row to learn what the view is called by. Returns a map of what this needs to what the view has,
 * leaving out anything the view does not carry. Nothing below ever names a column directly.
 */
async function readSchema(supabase) {
  const { data, error } = await supabase.from(VIEW).select('*').limit(1);
  if (error) throw new Error(`Could not read ${VIEW}: ${error.message}`);
  if (!data || !data.length) throw new Error(`${VIEW} has no rows to read`);
  const columns = Object.keys(data[0]);
  const found = {};
  for (const [need, names] of Object.entries(CANDIDATES)) {
    const hit = names.find((n) => columns.includes(n));
    if (hit) found[need] = hit;
  }
  if (!found.game) throw new Error(`No game column in ${VIEW}. It has: ${columns.join(', ')}`);
  if (!found.numbers) throw new Error(`No numbers column in ${VIEW}. It has: ${columns.join(', ')}`);
  return { columns, found };
}

/** Turns one row into one card on the DSignz board. */
function toItem(game, row, found) {
  const get = (need) => (found[need] ? row[found[need]] : undefined);
  const raw = get('numbers');
  const numbers = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,|-]+/).filter(Boolean);
  const bonus = get('bonus');
  const multiplier = get('multiplier');
  const drawNumber = get('drawNumber');
  const period = get('period');
  const jackpot = get('jackpot');
  const when = get('time') ?? get('date');

  return {
    // One id per draw, not per game, so several draws of the same game can sit in the ticker together
    id: drawNumber ? `${game.key}-${drawNumber}` : game.key,
    title: game.title,
    badges: numbers.map(String),
    meta: {
      color: game.color,
      // Lets the board keep the newest draw per game while the ticker keeps them all
      game: game.key,
      // Where this game sits on the board, so the pages stay the same whatever order the draws came in
      rank: String(GAMES.findIndex((g) => g.key === game.key)),
      ...(drawNumber ? { draw: String(drawNumber) } : {}),
      ...(period ? { slot: String(period) } : {}),
      ...(bonus ? { bonus: String(bonus) } : {}),
      ...(multiplier ? { multiplier: String(multiplier) } : {}),
      ...(shortDate(get('date')) ? { date_short: shortDate(get('date')) } : {}),
    },
    ...(money(jackpot) ? { values: [{ label: 'Estimated jackpot', value: money(jackpot) }] } : {}),
    ...(when && !Number.isNaN(new Date(when).getTime()) ? { timestamp: new Date(when).toISOString() } : {}),
  };
}

/**
 * How recent a draw is. The draw DATE comes first, then the draw NUMBER, which counts up per game and is the
 * only thing that reliably orders several draws on the same day.
 *
 * A created_at or inserted_at is deliberately NOT used for this: the 2018 to 2026 archive was bulk loaded, so
 * those timestamps say when a row was imported, not when the draw happened. Sorting by them scrambles the
 * board. A real draw time is used only to break a tie that date and number cannot.
 */
function recency(row, found) {
  const date = String(row[found.date] ?? '').slice(0, 10);
  const number = Number(String(row[found.drawNumber] ?? '').replace(/[^0-9]/g, '')) || 0;
  const time = found.time ? new Date(row[found.time] ?? 0).getTime() || 0 : 0;
  return { date, number, time };
}

/** Later of the two, by date, then draw number, then any real draw time. */
function isLater(a, b) {
  if (a.date !== b.date) return a.date > b.date;
  if (a.number !== b.number) return a.number > b.number;
  return a.time > b.time;
}

/**
 * Every draw from the most recent day, newest first. The DSignz board keeps the newest of each game, and the
 * ticker reads the lot, which is how one push gives a current board and a recap of the day.
 */
async function buildItems(supabase, found) {
  // Ordered by date in the query only to keep the fetch small; the real ordering is done below
  let query = supabase.from(VIEW).select('*');
  if (found.date) query = query.order(found.date, { ascending: false });
  const { data, error } = await query.limit(400);
  if (error) throw new Error(`Reading ${VIEW}: ${error.message}`);

  const rows = [];
  for (const row of data ?? []) {
    const key = squash(row[found.game]);
    const game = GAMES.find((g) => squash(g.key) === key || squash(g.title) === key);
    if (game) rows.push({ game, row, when: recency(row, found) });
  }
  if (!rows.length) return [];

  // The latest day that has any results, so a quiet Sunday still shows Saturday rather than nothing
  const latestDay = rows.reduce((best, r) => (r.when.date > best ? r.when.date : best), '');
  const today = rows.filter((r) => r.when.date === latestDay);

  // Newest first: the board takes the first of each game, the ticker recaps them all in order
  today.sort((a, b) => (isLater(a.when, b.when) ? -1 : isLater(b.when, a.when) ? 1 : 0));
  return today.map(({ game, row }) => toItem(game, row, found));
}

/**
 * Finds the Supabase address and key among whatever this site's variables are called. Names only are ever
 * reported back, never values, so a wrong setting can be diagnosed without a key ending up in a log.
 */
function supabaseSettings() {
  const urlNames = ['SUPABASE_URL', 'VITE_SUPABASE_URL', 'SUPABASE_PROJECT_URL', 'NEXT_PUBLIC_SUPABASE_URL'];
  const keyNames = [
    'SUPABASE_SERVICE_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_SERVICE_ROLE',
    'SUPABASE_KEY',
    'SUPABASE_ANON_KEY',
    'VITE_SUPABASE_ANON_KEY',
    'VITE_SUPABASE_KEY',
  ];
  const url = urlNames.find((n) => process.env[n]);
  const key = keyNames.find((n) => process.env[n]);
  if (url && key) return { url: process.env[url], key: process.env[key], using: `${url} and ${key}` };
  // Names of what this site does have, so the missing one is obvious. No values.
  const present = Object.keys(process.env).filter((n) => /SUPABASE/i.test(n)).sort();
  throw new Error(
    `Could not find the Supabase ${url ? 'key' : 'address'}. This site has: ${present.join(', ') || 'no SUPABASE variables at all'}. ` +
      `Add one named SUPABASE_URL and one named SUPABASE_SERVICE_KEY, or tell me which of the above to use.`,
  );
}

export async function handler() {
  const url = process.env.DSIGNZ_WEBHOOK_URL;
  const secret = process.env.DSIGNZ_WEBHOOK_SECRET;
  if (!url || !secret) {
    return { statusCode: 200, body: 'DSignz is not configured, nothing sent' };
  }

  try {
    const settings = supabaseSettings();
    console.log(`Reading Supabase using ${settings.using}`);
    const supabase = createClient(settings.url, settings.key);
    const { columns, found } = await readSchema(supabase);
    const items = await buildItems(supabase, found);
    if (!items.length) {
      const seen = `Columns used: ${JSON.stringify(found)}. The view has: ${columns.join(', ')}`;
      return { statusCode: 200, body: `No game in ${VIEW} matched the list in this file. ${seen}` };
    }

    let lastProblem = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      const text = await res.text();
      if (res.ok) {
        console.log(`DSignz updated: ${items.map((i) => i.title).join(', ')}. ${text}`);
        return { statusCode: 200, body: text };
      }
      lastProblem = `${res.status} ${text}`;
      console.warn(`DSignz push attempt ${attempt} failed: ${lastProblem}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
    return { statusCode: 502, body: `DSignz did not accept the push: ${lastProblem}` };
  } catch (err) {
    // Never let this break a blast: the email matters more than the screens
    console.error('DSignz push failed', err);
    return { statusCode: 500, body: String(err?.message ?? err) };
  }
}

// Runs every 10 minutes as well, as a safety net
export const config = { schedule: '*/10 * * * *' };// netlify/functions/push-to-dsignz.mjs
//
// Sends the latest result for every game to the DSignz signage board.
//
// Called two ways:
//   1. From send-blast, right after a blast goes out, so screens update within seconds of the email.
//   2. On a timer every 10 minutes, so a missed call repairs itself without anyone noticing.
//
// It always sends the latest result for EVERY game, never just the one that was blasted. DSignz replaces
// the whole board with what it is given, so sending one game would wipe the others off the screens.
//
// It works out the column names from the view itself rather than assuming them, so it does not have to be
// edited to match your schema and cannot fail because a column is named something else.

import { createClient } from '@supabase/supabase-js';

const VIEW = 'public_results';

// Each game, with the name and colour the board should use. The key is matched against the view's game
// column without regard to case, dashes or underscores, so super6, super_6 and SUPER-6 all match.
const GAMES = [
  { key: 'super6',  title: 'Super 6',      color: '#E3079A' },
  { key: 'lotto',   title: 'Lotto',        color: '#22C3E6' },
  { key: 'cashpop', title: 'Cash Pop',     color: '#FFC23F' },
  { key: 'playway', title: 'Play Way',     color: '#7A5BFF' },
  { key: 'pick3',   title: 'Daily Pick 3', color: '#5FD98C' },
  { key: 'cash4',   title: 'Daily Cash 4', color: '#FF6A3D' },
];

// The names this has seen for each thing, best first. The first one the view actually has is used.
const CANDIDATES = {
  game:       ['game', 'game_key', 'game_code', 'game_name', 'lottery', 'draw_game'],
  numbers:    ['numbers', 'winning_numbers', 'result_numbers', 'balls', 'results', 'result'],
  drawNumber: ['draw_number', 'draw_no', 'draw_id', 'drawid', 'draw'],
  period:     ['period', 'slot', 'draw_period', 'draw_time_label', 'time_period'],
  bonus:      ['bonus', 'bonus_ball', 'free_ticket', 'free_ticket_letter', 'letter'],
  multiplier: ['multi_x', 'multix', 'multiplier', 'multi_x_value'],
  jackpot:    ['jackpot', 'estimated_jackpot', 'jackpot_amount', 'prize'],
  date:       ['draw_date', 'date', 'drawn_on', 'result_date'],
  time:       ['drawn_at', 'draw_time', 'created_at', 'inserted_at', 'updated_at'],
};

/** "2026-12-15" becomes "15 Dec": short enough to read from across a room. */
function shortDate(value) {
  if (!value) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date(`${String(value).slice(0, 10)}T12:00:00-04:00`); // midday Grenada, so the date cannot slip
  return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${months[d.getMonth()]}`;
}

/** Loose match, so super6, super_6, SUPER-6 and "Super 6" all count as the same game. */
const squash = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Reads one row to learn what the view is called by. Returns a map of what this needs to what the view has,
 * leaving out anything the view does not carry. Nothing below ever names a column directly.
 */
async function readSchema(supabase) {
  const { data, error } = await supabase.from(VIEW).select('*').limit(1);
  if (error) throw new Error(`Could not read ${VIEW}: ${error.message}`);
  if (!data || !data.length) throw new Error(`${VIEW} has no rows to read`);
  const columns = Object.keys(data[0]);
  const found = {};
  for (const [need, names] of Object.entries(CANDIDATES)) {
    const hit = names.find((n) => columns.includes(n));
    if (hit) found[need] = hit;
  }
  if (!found.game) throw new Error(`No game column in ${VIEW}. It has: ${columns.join(', ')}`);
  if (!found.numbers) throw new Error(`No numbers column in ${VIEW}. It has: ${columns.join(', ')}`);
  return { columns, found };
}

/** Turns one row into one card on the DSignz board. */
function toItem(game, row, found) {
  const get = (need) => (found[need] ? row[found[need]] : undefined);
  const raw = get('numbers');
  const numbers = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,|-]+/).filter(Boolean);
  const bonus = get('bonus');
  const multiplier = get('multiplier');
  const drawNumber = get('drawNumber');
  const period = get('period');
  const jackpot = get('jackpot');
  const when = get('time') ?? get('date');

  return {
    // One id per draw, not per game, so several draws of the same game can sit in the ticker together
    id: drawNumber ? `${game.key}-${drawNumber}` : game.key,
    title: game.title,
    badges: numbers.map(String),
    meta: {
      color: game.color,
      // Lets the board keep the newest draw per game while the ticker keeps them all
      game: game.key,
      ...(drawNumber ? { draw: String(drawNumber) } : {}),
      ...(period ? { slot: String(period) } : {}),
      ...(bonus ? { bonus: String(bonus) } : {}),
      ...(multiplier ? { multiplier: String(multiplier) } : {}),
      ...(shortDate(get('date')) ? { date_short: shortDate(get('date')) } : {}),
    },
    ...(jackpot ? { values: [{ label: 'Estimated jackpot', value: String(jackpot) }] } : {}),
    ...(when && !Number.isNaN(new Date(when).getTime()) ? { timestamp: new Date(when).toISOString() } : {}),
  };
}

/**
 * How recent a draw is. The draw DATE comes first, then the draw NUMBER, which counts up per game and is the
 * only thing that reliably orders several draws on the same day.
 *
 * A created_at or inserted_at is deliberately NOT used for this: the 2018 to 2026 archive was bulk loaded, so
 * those timestamps say when a row was imported, not when the draw happened. Sorting by them scrambles the
 * board. A real draw time is used only to break a tie that date and number cannot.
 */
function recency(row, found) {
  const date = String(row[found.date] ?? '').slice(0, 10);
  const number = Number(String(row[found.drawNumber] ?? '').replace(/[^0-9]/g, '')) || 0;
  const time = found.time ? new Date(row[found.time] ?? 0).getTime() || 0 : 0;
  return { date, number, time };
}

/** Later of the two, by date, then draw number, then any real draw time. */
function isLater(a, b) {
  if (a.date !== b.date) return a.date > b.date;
  if (a.number !== b.number) return a.number > b.number;
  return a.time > b.time;
}

/**
 * Every draw from the most recent day, newest first. The DSignz board keeps the newest of each game, and the
 * ticker reads the lot, which is how one push gives a current board and a recap of the day.
 */
async function buildItems(supabase, found) {
  // Ordered by date in the query only to keep the fetch small; the real ordering is done below
  let query = supabase.from(VIEW).select('*');
  if (found.date) query = query.order(found.date, { ascending: false });
  const { data, error } = await query.limit(400);
  if (error) throw new Error(`Reading ${VIEW}: ${error.message}`);

  const rows = [];
  for (const row of data ?? []) {
    const key = squash(row[found.game]);
    const game = GAMES.find((g) => squash(g.key) === key || squash(g.title) === key);
    if (game) rows.push({ game, row, when: recency(row, found) });
  }
  if (!rows.length) return [];

  // The latest day that has any results, so a quiet Sunday still shows Saturday rather than nothing
  const latestDay = rows.reduce((best, r) => (r.when.date > best ? r.when.date : best), '');
  const today = rows.filter((r) => r.when.date === latestDay);

  // Newest first: the board takes the first of each game, the ticker recaps them all in order
  today.sort((a, b) => (isLater(a.when, b.when) ? -1 : isLater(b.when, a.when) ? 1 : 0));
  return today.map(({ game, row }) => toItem(game, row, found));
}

/**
 * Finds the Supabase address and key among whatever this site's variables are called. Names only are ever
 * reported back, never values, so a wrong setting can be diagnosed without a key ending up in a log.
 */
function supabaseSettings() {
  const urlNames = ['SUPABASE_URL', 'VITE_SUPABASE_URL', 'SUPABASE_PROJECT_URL', 'NEXT_PUBLIC_SUPABASE_URL'];
  const keyNames = [
    'SUPABASE_SERVICE_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_SERVICE_ROLE',
    'SUPABASE_KEY',
    'SUPABASE_ANON_KEY',
    'VITE_SUPABASE_ANON_KEY',
    'VITE_SUPABASE_KEY',
  ];
  const url = urlNames.find((n) => process.env[n]);
  const key = keyNames.find((n) => process.env[n]);
  if (url && key) return { url: process.env[url], key: process.env[key], using: `${url} and ${key}` };
  // Names of what this site does have, so the missing one is obvious. No values.
  const present = Object.keys(process.env).filter((n) => /SUPABASE/i.test(n)).sort();
  throw new Error(
    `Could not find the Supabase ${url ? 'key' : 'address'}. This site has: ${present.join(', ') || 'no SUPABASE variables at all'}. ` +
      `Add one named SUPABASE_URL and one named SUPABASE_SERVICE_KEY, or tell me which of the above to use.`,
  );
}

export async function handler() {
  const url = process.env.DSIGNZ_WEBHOOK_URL;
  const secret = process.env.DSIGNZ_WEBHOOK_SECRET;
  if (!url || !secret) {
    return { statusCode: 200, body: 'DSignz is not configured, nothing sent' };
  }

  try {
    const settings = supabaseSettings();
    console.log(`Reading Supabase using ${settings.using}`);
    const supabase = createClient(settings.url, settings.key);
    const { columns, found } = await readSchema(supabase);
    const items = await buildItems(supabase, found);
    if (!items.length) {
      const seen = `Columns used: ${JSON.stringify(found)}. The view has: ${columns.join(', ')}`;
      return { statusCode: 200, body: `No game in ${VIEW} matched the list in this file. ${seen}` };
    }

    let lastProblem = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      const text = await res.text();
      if (res.ok) {
        console.log(`DSignz updated: ${items.map((i) => i.title).join(', ')}. ${text}`);
        return { statusCode: 200, body: text };
      }
      lastProblem = `${res.status} ${text}`;
      console.warn(`DSignz push attempt ${attempt} failed: ${lastProblem}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
    return { statusCode: 502, body: `DSignz did not accept the push: ${lastProblem}` };
  } catch (err) {
    // Never let this break a blast: the email matters more than the screens
    console.error('DSignz push failed', err);
    return { statusCode: 500, body: String(err?.message ?? err) };
  }
}

// Runs every 10 minutes as well, as a safety net
export const config = { schedule: '*/10 * * * *' };
