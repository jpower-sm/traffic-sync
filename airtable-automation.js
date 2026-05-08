// Airtable Automation > Run Script
// Lives in: "Stanley Marketplace Traffic" base (appLpbXn1mGmWYEY9)
// Trigger: At a scheduled time, daily, 7:00 AM Mountain Time
//
// Pulls yesterday's per-entrance hourly traffic from TMAS, writes 24 rows to the
// Hourly Traffic table, and upserts the daily total into the Stanley Marketplace
// > Daily Traffic table via the REST API.
//
// Paste the contents of this file into the Run Script step. Replace
// AIRTABLE_PAT_PLACEHOLDER with a Personal Access Token scoped to:
//   - data.records:read,write on appLpbXn1mGmWYEY9 (this base)
//   - data.records:read,write on appCvu98JyUxyu6Hx (Stanley Marketplace)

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

const url = `https://www.smssoftware.net/tmas/manTrafExp?fromDate=${tmasDate}&toDate=${tmasDate}&interval=60&hours=2&reqType=tdl&apiKey=${TMAS_API_KEY}&locationId=${TMAS_LOCATION}`;
const xml = await (await fetch(url)).text();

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
if (!records.length) throw new Error(`TMAS returned no records for ${isoDate}: ${xml.slice(0, 300)}`);

// Group: hour -> { entranceCol -> value }
const byHour = {};
for (let h = 0; h < 24; h++) byHour[h] = {};
for (const r of records) {
    const parts = r.storeId.split('|');
    const entrance = parts[1];
    const col = ENTRANCE_TO_FIELD[entrance];
    if (!col) continue;
    const hour = parseInt(r.trafficDate.slice(11, 13), 10);
    const v = parseFloat(r.trafficValue);
    byHour[hour][col] = v < 0 ? null : v;
}

// Upsert into local Hourly Traffic, keyed on Timestamp.
const hourlyTable = base.getTable('Hourly Traffic');
const existing = await hourlyTable.selectRecordsAsync({ fields: ['Timestamp'] });
const idByTs = {};
for (const rec of existing.records) {
    const t = rec.getCellValue('Timestamp');
    if (t) idByTs[new Date(t).toISOString()] = rec.id;
}

const syncedAt = new Date().toISOString();
const toCreate = [];
const toUpdate = [];
let dailyTotal = 0;
const ENTRANCE_COLS = ['East', 'North', 'South', 'Southeast', 'West'];

for (let h = 0; h < 24; h++) {
    const data = byHour[h];
    const tsIso = denverIsoTimestamp(isoDate, h);
    const tsUtc = new Date(tsIso).toISOString();
    const fields = {
        'Timestamp': tsIso,
        'Synced At': syncedAt,
    };
    for (const col of ENTRANCE_COLS) {
        if (data[col] != null) {
            fields[col] = data[col];
            dailyTotal += data[col];
        }
    }
    const recId = idByTs[tsUtc];
    if (recId) toUpdate.push({ id: recId, fields });
    else toCreate.push({ fields });
}

while (toCreate.length) await hourlyTable.createRecordsAsync(toCreate.splice(0, 50));
while (toUpdate.length) await hourlyTable.updateRecordsAsync(toUpdate.splice(0, 50));

// Upsert into Stanley Marketplace > Daily Traffic via REST API.
// Total = sum of the 5 customer entrances (Southeast Gate is treated as noise
// and not counted). Note: historical rows pre-2026-05 used the legacy
// all-entrance sum and may be slightly higher.
const dailyApi = `https://api.airtable.com/v0/${STANLEY_BASE_ID}/${DAILY_TABLE_ID}`;
const headers = { Authorization: `Bearer ${AIRTABLE_PAT}`, 'Content-Type': 'application/json' };
const filter = encodeURIComponent(`{Date} = '${isoDate}'`);
const search = await (await fetch(`${dailyApi}?filterByFormula=${filter}&maxRecords=1`, { headers })).json();

const dailyFields = {
    'Date': isoDate,
    'Traffic In': dailyTotal,
    'Traffic Out': 0,
    'Total': dailyTotal,
};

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
output.set('total', dailyTotal);
output.text(`✓ ${isoDate}: ${dailyTotal} visitors across 5 customer entrances`);
