#!/usr/bin/env node
/*
  Saves every Premier League fixture's kickoff time into data/kickoffs.json, for the Lineup Planner.

    node scripts/fetch-kickoffs.mjs

  Sleeper's schedule only gives each match's date, and a player locks at his own club's kickoff, so the planner
  needs the exact times. They come from the official Fantasy Premier League API (its gameweeks and club codes
  match Sleeper's), which browsers can't call directly; hence this file. Kickoffs move (TV picks, postponements),
  so it runs every half hour with the score logger.
*/
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const FPL = "https://fantasy.premierleague.com/api";
const FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "kickoffs.json");
const get = async (url) => { const r = await fetch(url, { headers: { "user-agent": "mater-league-site" } }); if (!r.ok) throw new Error(`${url} → ${r.status}`); return r.json(); };

const [boot, fixtures] = await Promise.all([get(`${FPL}/bootstrap-static/`), get(`${FPL}/fixtures/`)]);
const code = Object.fromEntries(boot.teams.map((t) => [t.id, t.short_name]));
const gw = {};
for (const f of fixtures) {
  if (!f.event || !f.kickoff_time) continue;   // postponed and not yet rescheduled
  (gw[f.event] ||= []).push([code[f.team_h], code[f.team_a], f.kickoff_time.replace(":00Z", "Z")]);
}
for (const w of Object.keys(gw)) gw[w].sort((a, b) => a[2].localeCompare(b[2]) || a[0].localeCompare(b[0]));
const body = JSON.stringify(gw);
const old = await readFile(FILE, "utf8").catch(() => "");
// only rewrite when a kickoff changed, so the bot doesn't commit a new timestamp every half hour
if (old.includes(body)) { console.log("Kickoff times unchanged."); process.exit(0); }
await writeFile(FILE, `{"updated":"${new Date().toISOString()}","gw":${body}}\n`);
console.log(`Saved ${Object.values(gw).flat().length} kickoffs across ${Object.keys(gw).length} gameweeks.`);
