// netlify/functions/push-to-dsignz.mjs
//
// Sends the latest result for every game to the DSignz signage board.
//
// It is called in two ways:
//   1. From send-blast, right after a blast goes out, so screens update within seconds of the email.
//   2. On a timer every 10 minutes, so a missed call repairs itself without anyone noticing.
//
// It always sends the latest result for EVERY game, never just the one that was blasted. DSignz replaces
// the whole board with what it is given, so sending one game would wipe the others off the screens.

import { createClient } from '@supabase/supabase-js';

// Each game, with the name and colour the board should use. The key must match the game value stored in
// Supabase. Change the right hand side to match your own rows if any of these differ.
const GAMES = [
  { key: 'super6',  title: 'Super 6',      color: '#E3079A' },
  { key: 'lotto',   title: 'Lotto',        color: '#22C3E6' },
  { key: 'playway', title: 'Play Way',     color: '#7A5BFF' },
  { key: 'cashpop', title: 'Cash Pop',     color: '#FFC23F' },
  { key: 'pick3',   title: 'Daily Pick 3', color: '#5FD98C' },
  { key: 'cash4',   title: 'Daily Cash 4', color: '#FF6A3D' },
];

/** "2026-12-15" becomes "15 Dec": short enough to read from across a room. */
function shortDate(value) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date(`${String(value).slice(0, 10)}T12:00:00-04:00`); // midday Grenada, so the date cannot slip
  return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${months[d.getMonth()]}`;
}

/** Turns one result row from Supabase into one card on the DSignz board. */
function toItem(game, row) {
  const numbers = Array.isArray(row.numbers)
    ? row.numbers
    : String(row.numbers ?? '').split(/[\s,-]+/).filter(Boolean);

  const item = {
    id: game.key,
    title: game.title,
    badges: numbers.map(String),
    meta: {
      color: game.color,
      ...(row.draw_number ? { draw: String(row.draw_number) } : {}),
      ...(row.period ? { slot: String(row.period) } : {}),      // Cash Pop and the dailies
      ...(row.free_ticket ? { bonus: String(row.free_ticket) } : {}), // Lotto letter
      ...(row.bonus ? { bonus: String(row.bonus) } : {}),        // Super 6 bonus ball
      ...(row.multi_x ? { multiplier: String(row.multi_x) } : {}), // Multi-X
      ...(shortDate(row.draw_date) ? { date_short: shortDate(row.draw_date) } : {}),
    },
    ...(row.jackpot ? { values: [{ label: 'Estimated jackpot', value: String(row.jackpot) }] } : {}),
    ...(row.drawn_at ? { timestamp: new Date(row.drawn_at).toISOString() } : {}),
  };
  return item;
}

/** Builds the whole board: the newest result for each game. */
async function buildItems(supabase) {
  const items = [];
  for (const game of GAMES) {
    const { data, error } = await supabase
      .from('public_results')
      .select('*')
      .eq('game', game.key)
      .order('draw_date', { ascending: false })
      .order('drawn_at', { ascending: false })
      .limit(1);
    if (error) throw new Error(`Reading ${game.key}: ${error.message}`);
    if (data && data.length) items.push(toItem(game, data[0]));
  }
  return items;
}

export async function handler() {
  const url = process.env.DSIGNZ_WEBHOOK_URL;
  const secret = process.env.DSIGNZ_WEBHOOK_SECRET;
  if (!url || !secret) {
    // Not an error: the link is simply not switched on yet
    return { statusCode: 200, body: 'DSignz is not configured, nothing sent' };
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const items = await buildItems(supabase);
    if (!items.length) return { statusCode: 200, body: 'No results to send' };

    // Three tries, waiting a little longer each time, so a brief hiccup does not leave the board stale
    let lastProblem = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      const text = await res.text();
      if (res.ok) {
        console.log(`DSignz updated: ${items.length} games. ${text}`);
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
