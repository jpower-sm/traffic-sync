// One-time backfill: populates the new fields on Stanley Marketplace > Daily
// Traffic for every existing row.
//
// What it writes per row:
//   - East, North, South, Southeast, West — from Hourly Traffic (sum across the 24
//     hours of that calendar date in America/Denver)
//   - TMAS Total — fresh fetch from TMAS reqType=tdd, interval=1440 (server-side
//     daily aggregate, same source the legacy GH Action used)
//
// What it does NOT touch:
//   - Total (your operational/reported number)
//   - Corrected? (manual-override flag)
//   - Notes, Billing Period, Traffic In, Traffic Out, anything else
//
// Run once locally:
//   node backfill-daily.js
//
// Idempotent — re-running is safe; it overwrites the same fields with the same
// computed values.
//
// Required .env (in addition to the standard backfill.js vars):
//   STANLEY_BASE_ID=appCvu98JyUxyu6Hx
//   DAILY_TABLE_ID=tbldDIETuDhg6kJoB

import { config } from 'dotenv';
config();

const {
    TMAS_API_KEY,
    TMAS_LOCATION_ID,
    AIRTABLE_PAT,
    HOURLY_BASE_ID,
    HOURLY_TABLE_ID,
    STANLEY_BASE_ID,
    DAILY_TABLE_ID,
} = process.env;

const required = {
    TMAS_API_KEY, TMAS_LOCATION_ID, AIRTABLE_PAT,
    HOURLY_BASE_ID, HOURLY_TABLE_ID, STANLEY_BASE_ID, DAILY_TABLE_ID,
};
for (const [name, val] of Object.entries(required)) {
    if (!val) throw new Error(`Missing env var: ${name}`);
}

const ENTRANCE_COLS = ['East', 'North', 'South', 'Southeast', 'West'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseTmas(xml) {
    const out = [];
    const dataRe = /<data\s+([^/>]+)\/>/g;
    const attrRe = /(\w+)="([^"]*)"/g;
    let match;
    while ((match = dataRe.exec(xml)) !== null) {
        const attrs = {};
        let am;
        attrRe.lastIndex = 0;
        while ((am = attrRe.exec(match[1])) !== null) attrs[am[1]] = am[2];
        out.push(attrs);
    }
    return out;
}

async function fetchAll(baseId, tableId, fields, filterByFormula) {
    const rows = [];
    let offset;
    do {
        const url = new URL(`https://api.airtable.com/v0/${baseId}/${tableId}`);
        for (const f of fields) url.searchParams.append('fields[]', f);
        url.searchParams.set('pageSize', '100');
        if (filterByFormula) url.searchParams.set('filterByFormula', filterByFormula);
        if (offset) url.searchParams.set('offset', offset);
        const res = await fetch(url, { headers: { Authorization: `Bearer ${AIRTABLE_PAT}` } });
        if (!res.ok) throw new Error(`fetchAll ${tableId} ${res.status}: ${await res.text()}`);
        const j = await res.json();
        rows.push(...j.records);
        offset = j.offset;
        await sleep(220);
    } while (offset);
    return rows;
}

async function patchRecords(baseId, tableId, records) {
    const url = `https://api.airtable.com/v0/${baseId}/${tableId}`;
    const res = await fetch(url, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${AIRTABLE_PAT}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ records }),
    });
    if (!res.ok) throw new Error(`PATCH ${res.status}: ${await res.text()}`);
    await sleep(220);
}

function* monthRanges(startIso, endIso) {
    let cur = new Date(`${startIso}T00:00:00Z`);
    const end = new Date(`${endIso}T00:00:00Z`);
    while (cur <= end) {
        const monthStart = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth(), 1));
        const monthEndDay = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 0));
        const rangeEnd = monthEndDay > end ? end : monthEndDay;
        const rangeStart = monthStart < cur ? cur : monthStart;
        const fmt = (d) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
        yield { from: fmt(rangeStart), to: fmt(rangeEnd) };
        cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
    }
}

console.log('Loading Daily Traffic rows...');
const dailyRows = await fetchAll(STANLEY_BASE_ID, DAILY_TABLE_ID, ['Date']);
console.log(`  ${dailyRows.length} rows`);

console.log('Loading Hourly Traffic rows...');
const hourlyRows = await fetchAll(HOURLY_BASE_ID, HOURLY_TABLE_ID, [
    'Timestamp', ...ENTRANCE_COLS,
]);
console.log(`  ${hourlyRows.length} rows`);

// Aggregate hourly per-entrance by calendar date (Timestamp is stored with MT
// offset; first 10 chars = local calendar date in MT).
const byDate = new Map();
for (const r of hourlyRows) {
    const ts = r.fields.Timestamp;
    if (!ts) continue;
    const date = ts.slice(0, 10);
    if (!byDate.has(date)) {
        byDate.set(date, { East: 0, North: 0, South: 0, Southeast: 0, West: 0 });
    }
    const acc = byDate.get(date);
    for (const c of ENTRANCE_COLS) {
        const v = r.fields[c];
        if (typeof v === 'number') acc[c] += v;
    }
}
console.log(`  hourly aggregated into ${byDate.size} calendar dates\n`);

// Fetch TMAS daily aggregates month-by-month.
const dates = dailyRows.map((r) => r.fields.Date).filter(Boolean).sort();
const minDate = dates[0];
const maxDate = dates[dates.length - 1];
console.log(`Fetching TMAS daily aggregates from ${minDate} to ${maxDate}...`);

const tmasByDate = new Map();
let monthCount = 0;
for (const range of monthRanges(minDate, maxDate)) {
    monthCount++;
    process.stdout.write(`  [${monthCount}] ${range.from} → ${range.to} ... `);
    const url = `https://www.smssoftware.net/tmas/manTrafExp?fromDate=${range.from}&toDate=${range.to}&interval=1440&hours=2&reqType=tdd&apiKey=${TMAS_API_KEY}&locationId=${TMAS_LOCATION_ID}`;
    const res = await fetch(url);
    const xml = await res.text();
    const parsed = parseTmas(xml);
    let count = 0;
    for (const r of parsed) {
        const date = r.trafficDate.slice(0, 10);
        const v = parseFloat(r.trafficValue);
        if (v < 0) continue;
        tmasByDate.set(date, (tmasByDate.get(date) || 0) + v);
        count++;
    }
    console.log(`${count} records`);
    await sleep(2100);
}
console.log(`\n  TMAS aggregates loaded for ${tmasByDate.size} dates`);

// Build the patch list.
console.log('\nBuilding patch list...');
const patches = [];
let missingHourly = 0;
let missingTmas = 0;
for (const row of dailyRows) {
    const date = row.fields.Date;
    if (!date) continue;
    const fields = {};
    const hourly = byDate.get(date);
    if (hourly) {
        for (const c of ENTRANCE_COLS) fields[c] = hourly[c];
    } else {
        missingHourly++;
    }
    const tmas = tmasByDate.get(date);
    if (typeof tmas === 'number') {
        fields['TMAS Total'] = tmas;
    } else {
        missingTmas++;
    }
    if (Object.keys(fields).length === 0) continue;
    patches.push({ id: row.id, fields });
}
console.log(`  ${patches.length} rows to patch`);
if (missingHourly) console.log(`  ${missingHourly} dates have no Hourly Traffic data (likely pre-2023)`);
if (missingTmas) console.log(`  ${missingTmas} dates have no TMAS aggregate`);

// PATCH in batches of 10.
console.log('\nPatching...');
let patched = 0;
while (patches.length) {
    const batch = patches.splice(0, 10);
    await patchRecords(STANLEY_BASE_ID, DAILY_TABLE_ID, batch);
    patched += batch.length;
    if (patched % 100 === 0 || patches.length === 0) {
        console.log(`  ${patched} patched`);
    }
}

console.log(`\nDone. Updated ${patched} rows.`);
