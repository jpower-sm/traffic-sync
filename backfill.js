// One-time backfill: populates the Hourly Traffic table in the Stanley
// Marketplace Traffic base from 2023-01-01 through yesterday using TMAS
// reqType=tdl + interval=60 (per-entrance hourly).
//
// Run once locally:
//   node backfill.js
//
// Idempotent — fetches existing Timestamp values first and skips rows already
// loaded, so it's safe to re-run if the script gets interrupted.
//
// Required .env:
//   TMAS_API_KEY=
//   TMAS_LOCATION_ID=SAM000
//   AIRTABLE_PAT=        (PAT with read+write on the Hourly Traffic base)
//   HOURLY_BASE_ID=appLpbXn1mGmWYEY9
//   HOURLY_TABLE_ID=tblwwvy8QQhSosCXm

import { config } from 'dotenv';
config();

const {
    TMAS_API_KEY,
    TMAS_LOCATION_ID,
    AIRTABLE_PAT,
    HOURLY_BASE_ID,
    HOURLY_TABLE_ID,
} = process.env;

const required = { TMAS_API_KEY, TMAS_LOCATION_ID, AIRTABLE_PAT, HOURLY_BASE_ID, HOURLY_TABLE_ID };
for (const [name, val] of Object.entries(required)) {
    if (!val) throw new Error(`Missing env var: ${name}`);
}

const START = '2023-01-01';

// Southeast Gate is a service gate; treated as noise and not stored.
const ENTRANCE_TO_FIELD = {
    'East Entrance': 'East',
    'North Entrance': 'North',
    'South Entrance': 'South',
    'Southeast Entrance': 'Southeast',
    'West Entrance': 'West',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseTmas(xml) {
    const records = [];
    const dataRe = /<data\s+([^/>]+)\/>/g;
    const attrRe = /(\w+)="([^"]*)"/g;
    let match;
    while ((match = dataRe.exec(xml)) !== null) {
        const attrs = {};
        let am;
        attrRe.lastIndex = 0;
        while ((am = attrRe.exec(match[1])) !== null) attrs[am[1]] = am[2];
        records.push(attrs);
    }
    return records;
}

// Build an ISO 8601 timestamp for a Denver wall-clock moment, with the correct
// DST-aware offset (-07:00 in winter, -06:00 in summer).
function denverIsoTimestamp(dateIso, hour) {
    const probe = new Date(`${dateIso}T${String(hour).padStart(2, '0')}:00:00Z`);
    const offsetStr = new Intl.DateTimeFormat('en', {
        timeZone: 'America/Denver',
        timeZoneName: 'longOffset',
    }).formatToParts(probe).find((p) => p.type === 'timeZoneName').value;
    const offset = offsetStr.replace('GMT', '') || '+00:00';
    return `${dateIso}T${String(hour).padStart(2, '0')}:00:00${offset}`;
}

function yesterdayInDenver() {
    const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Denver',
        year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const [y, m, d] = today.split('-').map(Number);
    const yest = new Date(Date.UTC(y, m - 1, d));
    yest.setUTCDate(yest.getUTCDate() - 1);
    return yest.toISOString().slice(0, 10);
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

async function fetchExistingTimestamps() {
    const set = new Set();
    let offset;
    do {
        const url = new URL(`https://api.airtable.com/v0/${HOURLY_BASE_ID}/${HOURLY_TABLE_ID}`);
        url.searchParams.append('fields[]', 'Timestamp');
        url.searchParams.set('pageSize', '100');
        if (offset) url.searchParams.set('offset', offset);
        const res = await fetch(url, { headers: { Authorization: `Bearer ${AIRTABLE_PAT}` } });
        if (!res.ok) throw new Error(`fetchExistingTimestamps ${res.status}: ${await res.text()}`);
        const j = await res.json();
        for (const r of j.records) {
            const t = r.fields.Timestamp;
            if (t) set.add(new Date(t).toISOString());
        }
        offset = j.offset;
        await sleep(220);
    } while (offset);
    return set;
}

async function createBatch(records) {
    const url = `https://api.airtable.com/v0/${HOURLY_BASE_ID}/${HOURLY_TABLE_ID}`;
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${AIRTABLE_PAT}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ records }),
    });
    if (!res.ok) throw new Error(`createBatch ${res.status}: ${await res.text()}`);
    await sleep(220);
}

async function fetchTmasMonth(from, to) {
    const url = `https://www.smssoftware.net/tmas/manTrafExp?fromDate=${from}&toDate=${to}&interval=60&hours=2&reqType=tdl&apiKey=${TMAS_API_KEY}&locationId=${TMAS_LOCATION_ID}`;
    const res = await fetch(url);
    return parseTmas(await res.text());
}

const endIso = yesterdayInDenver();
console.log(`Backfilling Hourly Traffic from ${START} to ${endIso}...`);
console.log(`Loading existing Timestamp values to skip duplicates...`);
const existing = await fetchExistingTimestamps();
console.log(`Found ${existing.size} existing rows.\n`);

let createdTotal = 0;
let skippedTotal = 0;
let monthCount = 0;

for (const range of monthRanges(START, endIso)) {
    monthCount++;
    process.stdout.write(`[${monthCount}] ${range.from} → ${range.to} ... `);

    const tmasRecords = await fetchTmasMonth(range.from, range.to);
    await sleep(2100);

    const byBucket = new Map();
    for (const r of tmasRecords) {
        const parts = r.storeId.split('|');
        const entrance = parts[1];
        const col = ENTRANCE_TO_FIELD[entrance];
        if (!col) continue;
        const dateIso = r.trafficDate.slice(0, 10);
        const hour = parseInt(r.trafficDate.slice(11, 13), 10);
        const tsIso = denverIsoTimestamp(dateIso, hour);
        const tsUtc = new Date(tsIso).toISOString();
        if (!byBucket.has(tsUtc)) byBucket.set(tsUtc, { tsIso, vals: {} });
        const v = parseFloat(r.trafficValue);
        byBucket.get(tsUtc).vals[col] = v < 0 ? null : v;
    }

    const syncedAt = new Date().toISOString();
    const toCreate = [];
    for (const [tsUtc, info] of byBucket) {
        if (existing.has(tsUtc)) { skippedTotal++; continue; }
        const fields = {
            Timestamp: info.tsIso,
            'Synced At': syncedAt,
        };
        for (const [col, val] of Object.entries(info.vals)) {
            if (val != null) fields[col] = val;
        }
        toCreate.push({ fields });
        existing.add(tsUtc);
    }

    let monthCreated = 0;
    while (toCreate.length) {
        const batch = toCreate.splice(0, 10);
        await createBatch(batch);
        monthCreated += batch.length;
    }
    createdTotal += monthCreated;
    console.log(`+${monthCreated} (running total ${createdTotal})`);
}

console.log(`\nDone. Created ${createdTotal} rows, skipped ${skippedTotal} (already existed).`);
