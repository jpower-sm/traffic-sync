# Stanley Marketplace Traffic Sync

Daily traffic sync from TMAS (storetraffic.com) to Airtable. Replaces the old GitHub Action that lived in this repo.

## Architecture

```
TMAS API (reqType=tdl, interval=60)
       │
       ▼
Airtable Automation (Run Script, scheduled 7am MT daily)
   in base: Stanley Marketplace Traffic (appLpbXn1mGmWYEY9)
       │
       ├──► Hourly Traffic table (per-entrance, 24 rows/day)
       │
       └──► Stanley Marketplace > Daily Traffic table
                (cross-base write via Airtable REST API)
                preserves the existing Total semantic
                so Billing Period rollups keep working
```

The repo now contains only:

- `airtable-automation.js` — paste this into the Airtable Automation Run Script step. Version-controlled here so changes can be reviewed.
- `backfill.js` — one-time Node script. Populates the Hourly Traffic table from 2023-01-01 to yesterday. Idempotent (skips already-loaded rows).

## Setup (already done — kept for reference)

### Airtable Automation

1. Open base: **Stanley Marketplace Traffic** (`appLpbXn1mGmWYEY9`).
2. Automations → Create automation → name it "Daily TMAS Sync".
3. Trigger: **At a scheduled time**, every day at **7:00 AM Mountain Time**.
4. Action: **Run script**. Paste the contents of `airtable-automation.js`.
5. Replace `AIRTABLE_PAT_PLACEHOLDER` with the PAT (see below). The PAT must have `data.records:read,write` on both:
   - `appLpbXn1mGmWYEY9` (Stanley Marketplace Traffic)
   - `appCvu98JyUxyu6Hx` (Stanley Marketplace)
6. Test once with the "Run test" button while looking at yesterday's date.
7. Turn the automation on.

### Personal Access Token

Mint at https://airtable.com/create/tokens with the scopes above. The existing PAT in the old `.env` already had access to Stanley Marketplace; just extend its base list to include the new traffic base.

**Important:** the original `.env` was committed to git history with live API keys (rotate at convenience).

## Backfill (one-time)

```bash
cp .env.example .env
# fill in TMAS_API_KEY, AIRTABLE_PAT
npm install
node backfill.js
```

Takes ~12 minutes due to TMAS's 1-call-per-2-second rate limit. Inserts up to ~29,500 rows (24 hours × ~1,225 days). Safe to interrupt and resume — it skips rows that already exist by `Key` (`YYYY-MM-DD HH`).

## Data notes

- **Six entrances**, five "count": East, North, South, Southeast, West. Southeast Gate is a service gate, stored separately, **excluded** from the `Total` formula in the Hourly Traffic table.
- The **Daily Traffic** table in Stanley Marketplace gets the all-six-entrance sum to preserve historical comparability with the 1,200+ existing rows.
- TMAS returns `-1.0` during off-hours when sensors aren't reporting; the script treats those as null (blank cells), not zero, so charts show gaps rather than synthetic zeros.

## Hourly Traffic schema

| Field | Type | Source | Notes |
|---|---|---|---|
| Key | singleLineText | written | `YYYY-MM-DD HH`, primary, used as natural key for upsert idempotency |
| Timestamp | dateTime (America/Denver) | written | Canonical bucket-start moment with DST-correct offset. **Use this as the X-axis for time-series charts.** |
| East / North / South / Southeast / Southeast Gate / West | number | written | Per-entrance counts |
| Total | formula | derived | Sum of the 5 counted entrances (excludes Southeast Gate) |
| Synced At | dateTime | written | When the row was last upserted |

The original schema had separate `Date`, `Hour`, `Day of Week` written fields plus interim `Hour Label` and `Hour Start` formulas. Those have been superseded by `Timestamp` — derive whatever you need from it via formulas (e.g. `DATETIME_FORMAT({Timestamp}, 'YYYY-MM-DD')` for a date column, `HOUR({Timestamp})` for an hour column, `DATETIME_FORMAT({Timestamp}, 'dddd')` for day-of-week). Safe to delete the old columns from the Airtable UI.
