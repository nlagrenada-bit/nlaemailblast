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
/** Draw days of results sent each time (DSignz keeps the history itself) */
const HISTORY_DAYS = 4;
/** DSignz accepts up to 100 results in one update */
const MAX_ITEMS = 95;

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
  const found = { all: {} };
  for (const [need, names] of Object.entries(CANDIDATES)) {
    const present = names.filter((n) => columns.includes(n));
    if (present.length) {
      found[need] = present[0]; // the main one, used for sorting
      found.all[need] = present; // every one the view has, read in turn on each row
    }
  }
  if (!found.game) throw new Error(`No game column in ${VIEW}. It has: ${columns.join(', ')}`);
  if (!found.numbers) throw new Error(`No numbers column in ${VIEW}. It has: ${columns.join(', ')}`);
  return { columns, found };
}

/** Turns one row into one card on the DSignz board. */
function toItem(game, row, found) {
  // The first column of this kind that is filled in on THIS row. A view can hold both a bonus and a
  // free_ticket column, Super 6 using one and Lotto the other, so reading only the first would lose a letter.
  const get = (need) => {
    for (const col of found.all?.[need] ?? (found[need] ? [found[need]] : [])) {
      const v = row[col];
      if (v !== null && v !== undefined && String(v).trim() !== '') return v;
    }
    return undefined;
  };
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
      // The draw date as YYYY-MM-DD, so DSignz files the result under the right day whatever the time zone
      ...(/^\d{4}-\d{2}-\d{2}/.test(String(get('date') ?? '')) ? { date: String(get('date')).slice(0, 10) } : {}),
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
 * What the board and the ticker need, newest first:
 *   - the latest draw of EVERY game, whatever day it fell on, so the board always has all six. Super 6 and
 *     Lotto do not draw every day, and a board limited to today's draws would drop them on their off days.
 *   - every draw from the most recent day, so the ticker can recap it.
 * The DSignz board keeps the newest of each game and puts them in board order; the ticker reads the lot.
 */
async function buildItems(supabase, found) {
  let query = supabase.from(VIEW).select('*');
  if (found.date) query = query.order(found.date, { ascending: false });
  // 1000 is the most a Supabase query returns by default: weeks of draws, so even a weekly game is in it
  const { data, error } = await query.limit(1000);
  if (error) throw new Error(`Reading ${VIEW}: ${error.message}`);

  const rows = [];
  for (const row of data ?? []) {
    const key = squash(row[found.game]);
    const game = GAMES.find((g) => squash(g.key) === key || squash(g.title) === key);
    if (game) rows.push({ game, row, when: recency(row, found) });
  }
  if (!rows.length) return { items: [], missing: GAMES.map((g) => g.title) };

  const latestOf = new Map();
  for (const r of rows) {
    const held = latestOf.get(r.game.key);
    if (!held || isLater(r.when, held.when)) latestOf.set(r.game.key, r);
  }
  // Every draw from the last few draw days, plus the latest of every game however old (Super 6 draws twice a
  // week). DSignz keeps its own history from these, which feeds its Past results view, so a few days at a time
  // is plenty, and it stays under the 100 results DSignz accepts in one update.
  const days = [...new Set(rows.map((r) => r.when.date).filter(Boolean))].sort().reverse().slice(0, HISTORY_DAYS);
  const chosen = new Map();
  for (const r of latestOf.values()) chosen.set(`${r.game.key}|${r.when.number}|${r.when.date}`, r);
  for (const r of rows.filter((x) => days.includes(x.when.date))) chosen.set(`${r.game.key}|${r.when.number}|${r.when.date}`, r);

  const ordered = [...chosen.values()].sort((a, b) => (isLater(a.when, b.when) ? -1 : isLater(b.when, a.when) ? 1 : 0));
  // Never more than DSignz takes; the latest of every game is always kept, the oldest history goes first
  const latest = new Set(latestOf.values());
  while (ordered.length > MAX_ITEMS) {
    const i = ordered.map((r) => latest.has(r)).lastIndexOf(false);
    if (i < 0) break;
    ordered.splice(i, 1);
  }
  return {
    items: ordered.map(({ game, row }) => toItem(game, row, found)),
    missing: GAMES.filter((g) => !latestOf.has(g.key)).map((g) => g.title),
  };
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
    const { items, missing } = await buildItems(supabase, found);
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
        // Says exactly which games went, so a missing one is visible at once rather than discovered on a TV
        const games = [...new Set(items.map((i) => i.title))];
        const summary = { ...JSON.parse(text || '{}'), games, draws: items.length, ...(missing.length ? { missing } : {}) };
        console.log('DSignz updated', JSON.stringify(summary));
        return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(summary) };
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
