// Airtable Automation > Run Script
// Lives in: "Stanley Marketplace Traffic" base (appLpbXn1mGmWYEY9)
// Trigger: At a scheduled time, daily, 7:00 AM Mountain Time
//
// For yesterday's date (in America/Denver):
//   1. Pulls per-entrance hourly counts from TMAS (reqType=tdl, interval=60),
//      writes 24 rows to the local Hourly Traffic table.
//   2. Pulls the TMAS server-side daily aggregate (reqType=tdd, interval=1440)
//      and upserts the matching row in Stanley Marketplace > Daily Traffic
//      with the per-entrance daily sums + the TMAS aggregate. Skips writing
//      Total if the row's Corrected? checkbox is set, so manual placer.ai
//      overrides are preserved.
//
// Paste into the Run Script step. Replace AIRTABLE_PAT_PLACEHOLDER with a PAT
// scoped data.records:read,write on both bases.

const TMAS_API_KEY = '71AUH3AY8X5J53MR1RU58AKF4EHX6VBA';
const TMAS_LOCATION = 'SAM000';
const STANLEY_BASE_ID = 'appCvu98JyUxyu6Hx';
const DAILY_TABLE_ID = 'tbldDIETuDhg6kJoB';
const AIRTABLE_PAT = 'AIRTABLE_PAT_PLACEHOLDER';

// Southeast Gate is a service gate; treated as noise and not stored.
const ENTRANCE_TO_FIELD = {
    'East Entrance': 'East',
    'North Entrance': 'North',
    'South Entrance': 'South',
    'Southeast Entrance': 'Southeast',
    'West Entrance': 'West',
};
const ENTRANCE_COLS = ['East', 'North', 'South', 'Southeast', 'West'];

// Yesterday in America/Denver (TMAS reports in store-local time, which is MT)
const todayDenver = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Denver',
    year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
const [yy, mm, dd] = todayDenver.split('-').map(Number);
const yesterday = new Date(Date.UTC(yy, mm - 1, dd));
yesterday.setUTCDate(yesterday.getUTCDate() - 1);
const isoDate = yesterday.toISOString().slice(0, 10);
const tmasDate = `${yesterday.getUTCMonth() + 1}/${yesterday.getUTCDate()}/${yesterday.getUTCFullYear()}`;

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

function parseTmas(xml) {
    const out = [];
    const dataRe = /<data\s+([^/>]+)\/>/g;
    const attrRe = /(\w+)="([^"]*)"/g;
    let m;
    while ((m = dataRe.exec(xml)) !== null) {
        const attrs = {};
        let am;
        attrRe.lastIndex = 0;
        while ((am = attrRe.exec(m[1])) !== null) attrs[am[1]] = am[2];
        out.push(attrs);
    }
    return out;
}

// 1. TMAS hourly per-entrance.
const hourlyXml = await (await fetch(
    `https://www.smssoftware.net/tmas/manTrafExp?fromDate=${tmasDate}&toDate=${tmasDate}&interval=60&hours=2&reqType=tdl&apiKey=${TMAS_API_KEY}&locationId=${TMAS_LOCATION}`
)).text();
const hourlyRecords = parseTmas(hourlyXml);
if (!hourlyRecords.length) throw new Error(`TMAS hourly returned no records for ${isoDate}`);

// 2. TMAS daily aggregate.
const dailyXml = await (await fetch(
    `https://www.smssoftware.net/tmas/manTrafExp?fromDate=${tmasDate}&toDate=${tmasDate}&interval=1440&hours=2&reqType=tdd&apiKey=${TMAS_API_KEY}&locationId=${TMAS_LOCATION}`
)).text();
const dailyAggregateRecords = parseTmas(dailyXml);
let tmasTotal = 0;
for (const r of dailyAggregateRecords) {
    const v = parseFloat(r.trafficValue);
    if (v >= 0) tmasTotal += v;
}

// Group hourly: hour -> { entranceCol -> value }
const byHour = {};
for (let h = 0; h < 24; h++) byHour[h] = {};
for (const r of hourlyRecords) {
    const entrance = r.storeId.split('|')[1];
    const col = ENTRANCE_TO_FIELD[entrance];
    if (!col) continue;
    const hour = parseInt(r.trafficDate.slice(11, 13), 10);
    const v = parseFloat(r.trafficValue);
    byHour[hour][col] = v < 0 ? null : v;
}

// 3. Upsert local Hourly Traffic, keyed on Timestamp.
const hourlyTable = base.getTable('Hourly Traffic');
const existingHourly = await hourlyTable.selectRecordsAsync({ fields: ['Timestamp'] });
const idByTs = {};
for (const rec of existingHourly.records) {
    const t = rec.getCellValue('Timestamp');
    if (t) idByTs[new Date(t).toISOString()] = rec.id;
}

const syncedAt = new Date().toISOString();
const toCreate = [];
const toUpdate = [];
const entranceTotals = { East: 0, North: 0, South: 0, Southeast: 0, West: 0 };

for (let h = 0; h < 24; h++) {
    const data = byHour[h];
    const tsIso = denverIsoTimestamp(isoDate, h);
    const tsUtc = new Date(tsIso).toISOString();
    const fields = { Timestamp: tsIso, 'Synced At': syncedAt };
    for (const col of ENTRANCE_COLS) {
        if (data[col] != null) {
            fields[col] = data[col];
            entranceTotals[col] += data[col];
        }
    }
    const recId = idByTs[tsUtc];
    if (recId) toUpdate.push({ id: recId, fields });
    else toCreate.push({ fields });
}

while (toCreate.length) await hourlyTable.createRecordsAsync(toCreate.splice(0, 50));
while (toUpdate.length) await hourlyTable.updateRecordsAsync(toUpdate.splice(0, 50));

const sensorSum = ENTRANCE_COLS.reduce((s, c) => s + entranceTotals[c], 0);

// 4. Upsert into Stanley Marketplace > Daily Traffic via REST API.
// Always writes per-entrance numbers and TMAS Total. Writes Total = TMAS Total
// only if the existing row's Corrected? is not set (so manual overrides
// from placer.ai etc. are preserved).
const dailyApi = `https://api.airtable.com/v0/${STANLEY_BASE_ID}/${DAILY_TABLE_ID}`;
const headers = { Authorization: `Bearer ${AIRTABLE_PAT}`, 'Content-Type': 'application/json' };
// DATESTR() because Airtable date fields don't compare to ISO strings via `=`
// (silently matches nothing → would create a duplicate every run).
const filter = encodeURIComponent(`DATESTR({Date}) = '${isoDate}'`);
const search = await (await fetch(
    `${dailyApi}?filterByFormula=${filter}&maxRecords=1&fields%5B%5D=Corrected%3F`,
    { headers }
)).json();

const corrected = search.records?.[0]?.fields?.['Corrected?'] === true;
const dailyFields = {
    Date: isoDate,
    'TMAS Total': tmasTotal,
    East: entranceTotals.East,
    North: entranceTotals.North,
    South: entranceTotals.South,
    Southeast: entranceTotals.Southeast,
    West: entranceTotals.West,
};
if (!corrected) dailyFields.Total = tmasTotal;

if (search.records && search.records.length) {
    await fetch(`${dailyApi}/${search.records[0].id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ fields: dailyFields }),
    });
} else {
    await fetch(dailyApi, {
        method: 'POST', headers, body: JSON.stringify({ fields: dailyFields }),
    });
}

output.set('date', isoDate);
output.set('tmasTotal', tmasTotal);
output.set('sensorSum', sensorSum);
output.set('variance', sensorSum - tmasTotal);
console.log(
    `✓ ${isoDate}: TMAS=${tmasTotal}, Sensors=${sensorSum}, Variance=${sensorSum - tmasTotal}`
    + (corrected ? ' (Total preserved — Corrected? was checked)' : '')
);
