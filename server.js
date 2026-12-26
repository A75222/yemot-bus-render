import express from 'express';

const app = express();
const PORT = process.env.PORT || 3000;

const FETCH_TIMEOUT_MS = 4500;
const CACHE_TTL_MS = 25_000;
const STALE_MAX_AGE_MS = 5 * 60_000;

const cache = new Map();

function sanitizeYemotText(text) {
  if (!text) return '';
  return String(text)
    .replace(/ת\./g, 'תחנה ')
    .replace(/[.\-&=,^*/\\"'`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : null;
}

function computeMinutesAway(item) {
  const direct =
    parseFiniteNumber(item?.minutesAway) ??
    parseFiniteNumber(item?.etaMinutes) ??
    parseFiniteNumber(item?.minutes);
  if (direct !== null) return direct;

  if (item?.eta) {
    const ts = Date.parse(item.eta);
    if (!Number.isNaN(ts)) {
      return Math.max(0, Math.round((ts - Date.now()) / 60000));
    }
  }
  return null;
}

function formatEtaHebrew(minutes) {
  if (minutes === 0) return 'מגיע כעת';
  if (minutes === 1) return 'בעוד דקה';
  if (minutes !== null) return `בעוד ${minutes} דקות`;
  return 'בקרוב';
}

function sendYemot(res, body) {
  res
    .status(200)
    .type('text/plain; charset=utf-8')
    .send(body);
}

function extractRawList(data, stopCode) {
  const visitsField = data?.visits;
  if (Array.isArray(data)) return data;
  if (Array.isArray(visitsField)) return visitsField;
  if (visitsField && typeof visitsField === 'object') {
    if (Array.isArray(visitsField[stopCode])) return visitsField[stopCode];
    return Object.values(visitsField).flat();
  }
  if (Array.isArray(data?.arrivals)) return data.arrivals;
  return [];
}

async function fetchLiveArrivals(stopCode) {
  const now = Date.now();
  const existing = cache.get(stopCode);

  if (existing && now - existing.ts < CACHE_TTL_MS) {
    return { arrivals: existing.arrivals, fromCache: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(`https://curlbus.app/${encodeURIComponent(stopCode)}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'yemot-bus-render/1.0',
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`CurlBus HTTP ${res.status}`);
    }

    const data = await res.json();
    const rawList = extractRawList(data, stopCode);

    const arrivals = rawList
      .map((item) => ({
        line: sanitizeYemotText(
          item?.routeShortName || item?.line_name || item?.line || item?.lineRef || ''
        ),
        dest: sanitizeYemotText(item?.destination || item?.headsign || ''),
        minutes: computeMinutesAway(item),
      }))
      .sort(
        (a, b) =>
          (a.minutes ?? Number.MAX_SAFE_INTEGER) - (b.minutes ?? Number.MAX_SAFE_INTEGER)
      )
      .slice(0, 4);

    cache.set(stopCode, { ts: now, arrivals });
    return { arrivals, fromCache: false };
  } catch (err) {
    if (existing && now - existing.ts < STALE_MAX_AGE_MS) {
      return { arrivals: existing.arrivals, fromCache: true, stale: true };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.get('/debug', async (req, res) => {
  const stop = String(req.query.stop || '20178').replace(/\D/g, '') || '20178';
  try {
    const r = await fetch(`https://curlbus.app/${encodeURIComponent(stop)}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'yemot-bus-render/1.0',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await r.text();
    res
      .status(200)
      .type('text/plain; charset=utf-8')
      .send(`STATUS: ${r.status}\n\n${text.slice(0, 1500)}`);
  } catch (err) {
    res
      .status(200)
      .type('text/plain; charset=utf-8')
      .send(`ERROR: ${err?.message || err}`);
  }
});

app.get('/bus', async (req, res) => {
  try {
    if (req.query.hangup === 'yes') {
      return sendYemot(res, 'noop=hangup');
    }

    const rawStopParam = req.query.stop;
    const rawStop = Array.isArray(rawStopParam)
      ? rawStopParam[rawStopParam.length - 1]
      : rawStopParam || '';
    const stopCode = String(rawStop).replace(/\D/g, '');

    if (!stopCode) {
      return sendYemot(
        res,
        'read=t-אנא הקישו את מספר התחנה וסולמית לסיום=stop,no,6,4,7,Digits,yes,,,,,,,,no'
      );
    }

    let arrivalsText = 'אין כרגע נתוני הגעה בזמן אמת';
    try {
      const { arrivals } = await fetchLiveArrivals(stopCode);
      if (arrivals.length > 0) {
        arrivalsText = arrivals
          .map((a) => {
            const linePart = a.line ? `קו ${a.line}` : 'אוטובוס';
            const eta = formatEtaHebrew(a.minutes);
            return `${linePart} ${a.dest ? `ל${a.dest}` : ''} ${eta}`.trim();
          })
          .join(' ו ');
      }
    } catch (err) {
      console.warn('Arrivals fallback:', err?.message || err);
    }

    const msg = sanitizeYemotText(`תחנה ${stopCode} ${arrivalsText}`);
    return sendYemot(res, `id_list_message=t-${msg}&go_to_folder=..`);
  } catch (err) {
    console.error('Server error:', err);
    return sendYemot(
      res,
      'id_list_message=t-אירעה שגיאה בשרת נסו שוב מאוחר יותר&go_to_folder=..'
    );
  }
});

app.use((_req, res) => {
  sendYemot(res, 'id_list_message=t-נתיב לא קיים&go_to_folder=..');
});

app.listen(PORT, () => {
  console.log(`Yemot bus server listening on port ${PORT}`);
});
