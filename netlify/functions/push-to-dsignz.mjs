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
const GAMES = [
  { key: 'super6',  title: 'Super 6',      color: '#E3079A' },
  { key: 'lotto',   title: 'Lotto',        color: '#22C3E6' },
  { key: 'playway', title: 'Play Way',     color: '#7A5BFF' },
  { key: 'cashpop', title: 'Cash Pop',     color: '#FFC23F' },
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
async function readSchema(supabase) {// netlify/functions/push-to-dsignz.mjs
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
  { key: 'playway', title: 'Play Way',     color: '#7A5BFF' },
  { key: 'cashpop', title: 'Cash Pop',     color: '#FFC23F' },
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
    id: game.key,
    title: game.title,
    badges: numbers.map(String),
    meta: {
      color: game.color,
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

/** The newest result for each game. Sorting happens here, not in the query, so no column name can break it. */
async function buildItems(supabase, found) {
  const order = found.time ?? found.date;
  let query = supabase.from(VIEW).select('*');
  if (order) query = query.order(order, { ascending: false });
  // Enough rows to hold the newest of every game several times over, whatever order they come in
  const { data, error } = await query.limit(400);
  if (error) throw new Error(`Reading ${VIEW}: ${error.message}`);

  const newestFor = new Map();
  for (const row of data ?? []) {
    const key = squash(row[found.game]);
    const game = GAMES.find((g) => squash(g.key) === key || squash(g.title) === key);
    if (!game) continue;
    const stamp = new Date(row[found.time] ?? row[found.date] ?? 0).getTime() || 0;
    const held = newestFor.get(game.key);
    if (!held || stamp > held.stamp) newestFor.set(game.key, { row, stamp });
  }
  // Kept in the order of GAMES, so the board does not reshuffle itself between pushes
  return GAMES.filter((g) => newestFor.has(g.key)).map((g) => toItem(g, newestFor.get(g.key).row, found));
}

export async function handler() {
  const url = process.env.DSIGNZ_WEBHOOK_URL;
  const secret = process.env.DSIGNZ_WEBHOOK_SECRET;
  if (!url || !secret) {
    return { statusCode: 200, body: 'DSignz is not configured, nothing sent' };
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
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
    id: game.key,
    title: game.title,
    badges: numbers.map(String),
    meta: {
      color: game.color,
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

/** The newest result for each game. Sorting happens here, not in the query, so no column name can break it. */
async function buildItems(supabase, found) {
  const order = found.time ?? found.date;
  let query = supabase.from(VIEW).select('*');
  if (order) query = query.order(order, { ascending: false });
  // Enough rows to hold the newest of every game several times over, whatever order they come in
  const { data, error } = await query.limit(400);
  if (error) throw new Error(`Reading ${VIEW}: ${error.message}`);

  const newestFor = new Map();
  for (const row of data ?? []) {
    const key = squash(row[found.game]);
    const game = GAMES.find((g) => squash(g.key) === key || squash(g.title) === key);
    if (!game) continue;
    const stamp = new Date(row[found.time] ?? row[found.date] ?? 0).getTime() || 0;
    const held = newestFor.get(game.key);
    if (!held || stamp > held.stamp) newestFor.set(game.key, { row, stamp });
  }
  // Kept in the order of GAMES, so the board does not reshuffle itself between pushes
  return GAMES.filter((g) => newestFor.has(g.key)).map((g) => toItem(g, newestFor.get(g.key).row, found));
}

export async function handler() {
  const url = process.env.DSIGNZ_WEBHOOK_URL;
  const secret = process.env.DSIGNZ_WEBHOOK_SECRET;
  if (!url || !secret) {
    return { statusCode: 200, body: 'DSignz is not configured, nothing sent' };
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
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
