/**
 * 실전 모의투자 — 시세 프록시 (Cloudflare Worker / 단일 파일)
 * ------------------------------------------------------------
 * Cloudflare Workers 대시보드에서 새 Worker를 만들고
 * 이 파일 내용을 그대로 붙여넣은 뒤 [Deploy]만 누르면 동작합니다.
 * (wrangler를 쓴다면: wrangler deploy worker.js)
 *
 * - 네이버 금융 공개 시세 API를 서버 쪽에서 대신 호출하고,
 *   브라우저가 쓸 수 있도록 Access-Control-Allow-Origin: * 를 붙여 돌려줍니다.
 * - 계좌·보유종목·체결내역은 서버에 저장하지 않습니다.
 *   (모두 아이패드 브라우저의 localStorage에 저장됩니다.)
 *
 * 엔드포인트 (mock-stock app.py와 동일):
 *   GET /api/ping
 *   GET /api/quotes?codes=005930,000660
 *   GET /api/stock/<code>?tf=day&count=180&fund=1   (tf: day|week|month|year|min5|min15|min30|min60)
 *   GET /api/chart/<code>?tf=day&count=180
 *   GET /api/search?q=삼성
 *   GET /api/market?market=KOSPI&sort=cap&page=1
 *   GET /api/sectors?kind=industry&q=
 *   GET /api/sector/<kind>/<no>?page=1&enrich=0
 *   GET /api/discover
 *   GET /api/disclosures/<code>?page=1&q=
 *   GET /api/disclosure/<code>/<id>
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const JSON_HEADERS = Object.assign(
  {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  },
  CORS_HEADERS
);

/* ------------------------------------------------------------------ */
/* 공통 유틸                                                            */
/* ------------------------------------------------------------------ */

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: JSON_HEADERS,
  });
}

function textResponse(body, status) {
  return new Response(body, {
    status: status || 200,
    headers: Object.assign(
      { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      CORS_HEADERS
    ),
  });
}

function kstHms() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + ":" + p(d.getUTCSeconds());
}

function toInt(v) {
  if (v === null || v === undefined) return 0;
  const s = String(v).replace(/[^\d\-]/g, "");
  if (!s || s === "-") return 0;
  const n = parseInt(s, 10);
  return isNaN(n) ? 0 : n;
}

function toFloat(v) {
  if (v === null || v === undefined) return 0;
  const s = String(v).replace(/[^\d.\-]/g, "");
  if (!s) return 0;
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

function cleanCode(raw) {
  return String(raw || "").replace(/[^0-9A-Za-z]/g, "");
}

async function fetchWithTimeout(url, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 9000);
  try {
    const init = Object.assign({}, opts || {});
    init.signal = controller.signal;
    init.headers = Object.assign(
      {
        "User-Agent": UA,
        "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
        Accept: "application/json, text/plain, */*",
      },
      (opts && opts.headers) || {}
    );
    return await fetch(url, init);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, timeoutMs, headers) {
  const res = await fetchWithTimeout(url, headers ? { headers: headers } : null, timeoutMs);
  if (!res.ok) throw new Error("HTTP " + res.status + " " + url);
  return await res.json();
}

/**
 * EUC-KR 원문도 UTF-8 TextDecoder로 읽습니다.
 * (fchart XML에서 필요한 <item data="..."> 부분은 전부 ASCII라 안전합니다.)
 */
async function fetchText(url, timeoutMs, headers) {
  const res = await fetchWithTimeout(url, headers ? { headers: headers } : null, timeoutMs);
  if (!res.ok) throw new Error("HTTP " + res.status + " " + url);
  const buf = await res.arrayBuffer();
  return new TextDecoder("utf-8").decode(buf);
}

function unescapeHtml(s) {
  return String(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

function stripTags(s) {
  return unescapeHtml(String(s).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/* ------------------------------------------------------------------ */
/* 네이버 금융 호출                                                     */
/* ------------------------------------------------------------------ */

async function fetchQuote(code) {
  const url =
    "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/basic";
  try {
    const d = await fetchJson(url, 7000);
    const price = toInt(d.closePrice);
    let change = toInt(d.compareToPreviousClosePrice);
    let ratio = toFloat(d.fluctuationsRatio);
    const direction = (d.compareToPreviousPrice || {}).name || "";
    if (direction === "FALLING") {
      if (change > 0) change = -change;
      if (ratio > 0) ratio = -ratio;
    }
    return {
      code: code,
      name: d.stockName || code,
      price: price,
      change: change,
      ratio: ratio,
      marketStatus: d.marketStatus || "",
      exchange: d.stockExchangeName || "",
      ok: price > 0,
    };
  } catch (e) {
    return { code: code, ok: false };
  }
}

/* ------------------------------------------------------------------ */
/* 분봉(5·15·30·60분) · 년봉 차트                                       */
/* ------------------------------------------------------------------ */

const MIN_TF = { min5: 5, min15: 15, min30: 30, min60: 60 };
const SESSION_START = 9 * 60; // 09:00 KST
const SESSION_END = 15 * 60 + 30; // 15:30 KST
let LAST_YAHOO_ERROR = "";

function pad2(n) {
  return String(n).padStart(2, "0");
}

function kstPartsFromMs(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
  };
}

/** 정규장(09:00~15:30) 안에서만 봉을 만든다. 봉 마감 시각(endMin)이 라벨이 된다.
 *  정확히 15:30에 찍히는 마감 동시호가 체결은 그날 마지막 봉에 포함한다. */
function sessionBucket(minOfDay, minutes) {
  if (minOfDay < SESSION_START) return null;
  if (minOfDay > SESSION_END) return null;
  if (minOfDay === SESSION_END) minOfDay = SESSION_END - 1;
  const startMin = SESSION_START + Math.floor((minOfDay - SESSION_START) / minutes) * minutes;
  return { startMin: startMin, endMin: Math.min(startMin + minutes, SESSION_END) };
}

/** 네이버 1분봉 — 최근 6거래일치(약 2,700봉)를 준다. */
async function fetchMinute1m(code) {
  const url =
    "https://api.stock.naver.com/chart/domestic/item/" +
    encodeURIComponent(code) +
    "/minute?startDateTime=19900101";
  const arr = await fetchJson(url, 12000, { Referer: "https://m.stock.naver.com/" });
  return Array.isArray(arr) ? arr : [];
}

/** 네이버 1분봉을 목표 간격으로 묶어 map에 채우고, 채운 날짜 집합을 돌려준다. */
function collectNaverMinuteBars(rows, minutes, map) {
  const days = new Set();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const dt = String(r.localDateTime || "");
    if (dt.length < 12) continue;
    const dayKey = dt.slice(0, 8);
    const mod = parseInt(dt.slice(8, 10), 10) * 60 + parseInt(dt.slice(10, 12), 10);
    const bucket = sessionBucket(mod, minutes);
    if (!bucket) continue;
    const o = toFloat(r.openPrice);
    const h = toFloat(r.highPrice);
    const l = toFloat(r.lowPrice);
    const c = toFloat(r.currentPrice);
    const v = toInt(r.accumulatedTradingVolume);
    if (!c) continue;
    const key = dayKey + ":" + bucket.endMin;
    days.add(dayKey);
    const bar = map.get(key);
    if (!bar) {
      map.set(key, {
        dayKey: dayKey,
        endMin: bucket.endMin,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: v,
        firstMin: mod,
      });
    } else {
      if (h > bar.high) bar.high = h;
      if (bar.low === 0 || l < bar.low) bar.low = l;
      bar.close = c;
      bar.volume += v;
      if (mod < bar.firstMin) {
        bar.open = o;
        bar.firstMin = mod;
      }
    }
  }
  return days;
}

/** 코스피는 .KS, 코스닥은 .KQ — 네이버 종목 정보의 거래소 이름으로 판단한다. */
async function yahooSuffix(code) {
  try {
    const d = await fetchJson(
      "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/basic",
      6000
    );
    const ex = String(d.stockExchangeName || "").toUpperCase();
    if (ex.indexOf("KOSDAQ") >= 0 || ex.indexOf("코스닥") >= 0) return "KQ";
    if (ex.indexOf("KOSPI") >= 0 || ex.indexOf("유가") >= 0 || ex.indexOf("코스피") >= 0) return "KS";
  } catch (e) {
    /* 거래소 정보를 못 받으면 아래에서 두 접미사를 모두 시도한다 */
  }
  return "";
}

const yahooCache = new Map(); // url -> { t, bars } (워커 인스턴스 안에서만 쓰는 90초 캐시)

/** Yahoo Finance 분봉 — 과거 구간(최대 60분봉 2년, 그 외 60일)을 채운다. */
async function fetchYahooMinuteBars(symbol, minutes, want) {
  const iv = minutes <= 5 ? "5m" : minutes <= 15 ? "15m" : minutes <= 30 ? "30m" : "60m";
  const perDay = Math.floor((SESSION_END - SESSION_START) / minutes) || 1;
  const tradingDays = Math.ceil(want / perDay) + 5;
  let calDays = Math.ceil(tradingDays * 1.45) + 10;
  const maxDays = minutes >= 60 ? 720 : 55;
  if (calDays > maxDays) calDays = maxDays;
  const now = Math.floor(Date.now() / 1000);
  const anchor = Math.floor(now / 3600) * 3600; // 캐시가 같은 시간대 요청에 재사용된다
  const url =
    "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(symbol) +
    "?interval=" +
    iv +
    "&period1=" +
    (anchor - calDays * 86400) +
    "&period2=" +
    (anchor + 86400);
  const hit = yahooCache.get(url);
  if (hit && Date.now() - hit.t < 90000) return hit.bars;
  const d = await fetchJson(url, 12000);
  const res = d && d.chart && d.chart.result && d.chart.result[0];
  if (!res || !res.timestamp) return [];
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const out = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const o = q.open ? q.open[i] : null;
    const h = q.high ? q.high[i] : null;
    const l = q.low ? q.low[i] : null;
    const c = q.close ? q.close[i] : null;
    if (o === null || h === null || l === null || c === null) continue;
    const p = kstPartsFromMs(res.timestamp[i] * 1000);
    const bucket = sessionBucket(p.h * 60 + p.mi, minutes);
    if (!bucket) continue;
    const v = q.volume && q.volume[i] !== null ? q.volume[i] : 0;
    // Yahoo가 장 마감 뒤 빈자리로 넣는 봉(거래량 0, 시=고=저=종)
    if (!v && o === h && h === l && l === c) continue;
    out.push({
      dayKey: "" + p.y + pad2(p.mo) + pad2(p.d),
      endMin: bucket.endMin,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
    });
  }
  if (yahooCache.size > 12) yahooCache.clear();
  yahooCache.set(url, { t: Date.now(), bars: out });
  return out;
}

function sortedMinuteBars(map) {
  const arr = Array.from(map.values()).sort((a, b) => {
    if (a.dayKey !== b.dayKey) return a.dayKey < b.dayKey ? -1 : 1;
    return a.endMin - b.endMin;
  });
  return arr.map((b) => {
    const mm = b.dayKey.slice(4, 6);
    const dd = b.dayKey.slice(6, 8);
    const hh = pad2(Math.floor(b.endMin / 60));
    const mi = pad2(b.endMin % 60);
    return {
      date: b.dayKey.slice(2, 4) + "/" + mm + "/" + dd + " " + hh + ":" + mi,
      label: mm + "." + dd + " " + hh + ":" + mi,
      open: Math.round(b.open),
      high: Math.round(b.high),
      low: Math.round(b.low),
      close: Math.round(b.close),
      volume: Math.round(b.volume),
    };
  });
}

/** Yahoo 분봉을 안전하게 시도한다(없는 티커·오류는 빈 배열). 짧게 한 번 더 재시도한다. */
async function tryYahooMinuteBars(symbol, minutes, want, attempts) {
  const tries = attempts || 2;
  for (let i = 0; i < tries; i++) {
    try {
      const bars = await fetchYahooMinuteBars(symbol, minutes, want);
      if (bars.length) return bars;
    } catch (e) {
      LAST_YAHOO_ERROR = symbol + " " + String(e && e.message ? e.message : e);
    }
    if (i + 1 < tries) await new Promise((r) => setTimeout(r, 250));
  }
  return [];
}

/**
 * 분봉 차트.
 *  - 최근 6거래일: 네이버 1분봉을 묶어 만든 봉(토스와 같은 '봉 마감 시각' 라벨, 15:30 봉 포함)
 *  - 그 이전: Yahoo Finance 분봉(장 마지막 30분 봉은 제공되지 않아 과거 날짜는 15:00 마감)
 */
async function fetchMinuteChart(code, minutes, count) {
  LAST_YAHOO_ERROR = "";
  const want = Math.max(30, Math.min(parseInt(count, 10) || 400, 800));
  let yBars = [];
  try {
    const suffix = await yahooSuffix(code);
    const suffixes = suffix ? [suffix, suffix === "KQ" ? "KS" : "KQ"] : ["KS", "KQ"];
    for (let i = 0; i < suffixes.length; i++) {
      const bars = await tryYahooMinuteBars(code + "." + suffixes[i], minutes, want);
      if (bars.length > yBars.length) yBars = bars;
    }
  } catch (e) {
    yBars = [];
  }

  const map = new Map();
  for (let i = 0; i < yBars.length; i++) {
    const b = yBars[i];
    map.set(b.dayKey + ":" + b.endMin, b);
  }

  try {
    const rows = await fetchMinute1m(code);
    const naverMap = new Map();
    const naverDays = collectNaverMinuteBars(rows, minutes, naverMap);
    if (naverDays.size) {
      Array.from(map.keys()).forEach((k) => {
        const bar = map.get(k);
        if (bar && naverDays.has(bar.dayKey)) map.delete(k);
      });
      naverMap.forEach((bar, k) => map.set(k, bar));
    }
  } catch (e) {
    /* 네이버 1분봉을 못 받으면 Yahoo 구간만 쓴다 */
  }

  let all = sortedMinuteBars(map);
  // 수집 창이 장중에서 시작해 잘린 첫날(봉이 몇 개 안 되는 날)은 버린다
  if (all.length > 10) {
    const firstDay = all[0].date.slice(0, 8);
    let k = 0;
    while (k < all.length && all[k].date.slice(0, 8) === firstDay) k++;
    if (k < 4) all = all.slice(k);
  }
  return all.slice(Math.max(0, all.length - want));
}

/** 년봉 — 네이버 월봉(최대 120개월)을 연 단위로 묶는다. 시=첫 달 시가, 종=마지막 달 종가. */
async function fetchYearChart(code, count) {
  const want = Math.max(5, Math.min(parseInt(count, 10) || 20, 40));
  let monthly = [];
  try {
    monthly = await fetchChart(code, "month", 120);
  } catch (e) {
    monthly = [];
  }
  const order = [];
  const byYear = {};
  for (let i = 0; i < monthly.length; i++) {
    const p = monthly[i] || {};
    const parts = String(p.date || "").split("/");
    if (parts.length < 2) continue;
    const yy = parseInt(parts[0], 10);
    if (!Number.isFinite(yy)) continue;
    // 거래정지 등으로 가격이 0인 달은 빼고 계산한다
    if (!(p.close > 0) || !(p.high > 0)) continue;
    const year = yy < 70 ? 2000 + yy : 1900 + yy;
    if (!byYear[year]) {
      byYear[year] = {
        open: p.open,
        high: p.high,
        low: p.low,
        close: p.close,
        volume: p.volume || 0,
      };
      order.push(year);
    } else {
      const b = byYear[year];
      if (p.high > b.high) b.high = p.high;
      if (p.low < b.low) b.low = p.low;
      b.close = p.close;
      b.volume += p.volume || 0;
    }
  }
  order.sort((a, b) => a - b);
  const bars = [];
  let prevClose = null;
  for (let i = 0; i < order.length; i++) {
    const y = order[i];
    const b = byYear[y];
    if (!(b.close > 0)) continue;
    bars.push({
      date: String(y),
      label: String(y),
      open: Math.round(b.open),
      high: Math.round(b.high),
      low: Math.round(b.low),
      close: Math.round(b.close),
      volume: Math.round(b.volume),
    });
    prevClose = b.close;
  }
  // 중간에 거래가 없던 해는 직전 종가로 평평한 봉을 넣어 축이 끊기지 않게 한다
  const filled = [];
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const curYear = parseInt(bar.date, 10);
    if (filled.length) {
      let prevYear = parseInt(filled[filled.length - 1].date, 10);
      let last = filled[filled.length - 1];
      while (prevYear + 1 < curYear) {
        prevYear += 1;
        filled.push({
          date: String(prevYear),
          label: String(prevYear),
          open: last.close,
          high: last.close,
          low: last.close,
          close: last.close,
          volume: 0,
        });
        last = filled[filled.length - 1];
      }
    }
    filled.push(bar);
  }
  return filled.slice(Math.max(0, filled.length - want));
}

/** tf 값에 따라 일·주·월 / 년 / 분봉 차트를 고른다. */
async function fetchChartAuto(code, timeframe, count) {
  const tf = String(timeframe || "day").toLowerCase();
  if (MIN_TF[tf]) return await fetchMinuteChart(code, MIN_TF[tf], count);
  if (tf === "year") return await fetchYearChart(code, count);
  return await fetchChart(code, tf, count);
}

async function fetchChart(code, timeframe, count) {
  let tf = timeframe;
  if (tf !== "day" && tf !== "week" && tf !== "month") tf = "day";
  let n = parseInt(count, 10) || 180;
  n = Math.max(30, Math.min(n, 700));
  const url =
    "https://fchart.stock.naver.com/sise.nhn?symbol=" +
    encodeURIComponent(code) +
    "&timeframe=" +
    tf +
    "&count=" +
    n +
    "&requestType=0";
  const points = [];
  try {
    const raw = await fetchText(url, 9000);
    const re = /<item data="([^"]+)"/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const parts = m[1].split("|");
      if (parts.length >= 6) {
        const dt = parts[0];
        points.push({
          date:
            dt.length === 8
              ? dt.slice(2, 4) + "/" + dt.slice(4, 6) + "/" + dt.slice(6, 8)
              : dt,
          open: parseInt(parts[1], 10),
          high: parseInt(parts[2], 10),
          low: parseInt(parts[3], 10),
          close: parseInt(parts[4], 10),
          volume: parseInt(parts[5], 10),
        });
      }
    }
  } catch (e) {
    /* 시세 서버 응답 실패 시 빈 배열 */
  }
  return points;
}

/** 위즈리포트 재무제표(연간/분기) — 실패하면 null */
async function fetchWisereport(code) {
  const pageUrl =
    "https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=" +
    encodeURIComponent(code);
  let enc = null;
  try {
    const page = await fetchText(pageUrl, 9000);
    const m = page.match(/encparam:\s*'([^']+)'/);
    if (!m) return null;
    enc = m[1];
  } catch (e) {
    return null;
  }

  const outData = {};
  const kinds = [
    ["annual", "Y"],
    ["quarter", "Q"],
  ];
  for (let i = 0; i < kinds.length; i++) {
    const key = kinds[i][0];
    const typ = kinds[i][1];
    try {
      const apiUrl =
        "https://navercomp.wisereport.co.kr/v2/company/ajax/cF1001.aspx?cmp_cd=" +
        encodeURIComponent(code) +
        "&fin_typ=0&freq_typ=" +
        typ +
        "&encparam=" +
        encodeURIComponent(enc) +
        "&id=cF1001";
      const tblAll = await fetchText(apiUrl, 9000, { Referer: pageUrl });
      const tables = tblAll.match(/<table[^>]*>[\s\S]*?<\/table>/g) || [];
      if (!tables.length) continue;
      const realTbl = tables[tables.length - 1];
      const periods = [];
      const rows = [];
      const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
      let tr;
      while ((tr = trRe.exec(realTbl)) !== null) {
        const trHtml = tr[1];
        const tds = [];
        const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
        let td;
        while ((td = tdRe.exec(trHtml)) !== null) tds.push(td[1]);
        const ths = [];
        const thRe = /<th[^>]*>([\s\S]*?)<\/th>/g;
        let th;
        while ((th = thRe.exec(trHtml)) !== null) ths.push(th[1]);

        if (!tds.length && ths.length >= 4) {
          for (let j = 0; j < ths.length; j++) {
            periods.push(
              stripTags(ths[j])
                .replace(" (IFRS별도)", "")
                .replace(" (IFRS연결)", "")
            );
          }
        } else if (tds.length && ths.length) {
          const label = stripTags(ths[0]);
          const vals = [];
          for (let j = 0; j < tds.length; j++) {
            const v = unescapeHtml(String(tds[j]).replace(/<[^>]+>/g, ""))
              .replace(/\s+/g, " ")
              .trim();
            vals.push(v || "-");
          }
          rows.push({ title: label, vals: vals.slice(0, Math.max(periods.length, 1)) });
        }
      }
      outData[key] = { periods: periods, rows: rows };
    } catch (e) {
      /* 분기 실패는 무시 */
    }
  }
  return outData;
}

function numOrNull(v) {
  const s = String(v == null ? "" : v).replace(/[^0-9.\-]/g, "");
  if (!s || s === "-" || s === ".") return null;
  const n = Number(s);
  return isFinite(n) ? n : null;
}

function avgBlock(values) {
  const clean = values.filter((v) => v != null && v > 0).sort((a, b) => a - b);
  const total = values.filter((v) => v != null).length;
  if (!clean.length) return { avg: null, median: null, samples: 0, total: total };
  const n = clean.length;
  const avg = clean.reduce((a, b) => a + b, 0) / n;
  const median = n % 2 ? clean[(n - 1) / 2] : (clean[n / 2 - 1] + clean[n / 2]) / 2;
  return { avg: Math.round(avg * 100) / 100, median: Math.round(median * 100) / 100, samples: n, total: total };
}

/** 네이버 기업개요(corporationSummary) 요약문 */
async function fetchCompanyOverview(code) {
  const out = { comments: [], text: "", source: "네이버 증권 기업개요" };
  try {
    const d = await fetchJson(
      "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/finance/annual",
      7000
    );
    const cs = d.corporationSummary || {};
    const keys = ["comment1", "comment2", "comment3"];
    for (let i = 0; i < keys.length; i++) {
      const v = String(cs[keys[i]] || "").replace(/\s+/g, " ").trim();
      if (v) out.comments.push(v);
    }
    out.text = out.comments.join(" ");
  } catch (e) {
    /* 무시 */
  }
  return out;
}

/** 동일업종 이름 + 시총 상위 비교 종목들의 PER·PBR 평균 */
async function fetchIndustryCompare(code, integ) {
  const src = integ || {};
  const industryCode = String(src.industryCode || "").replace(/[^0-9A-Za-z]/g, "");
  const peers = [];
  const seen = {};
  seen[code] = true;
  const list = src.industryCompareInfo || [];
  for (let i = 0; i < list.length && peers.length < 6; i++) {
    const c = String(list[i].itemCode || "").replace(/[^0-9A-Za-z]/g, "");
    if (!c || seen[c]) continue;
    seen[c] = true;
    peers.push({ code: c, name: String(list[i].stockName || c), market_value: numOrNull(list[i].marketValue) });
  }

  const out = {
    code: industryCode,
    name: "",
    total_count: null,
    change_rate: null,
    peers: [],
    peer_count: peers.length,
    per: avgBlock([]),
    pbr: avgBlock([]),
    basis: "동일업종 시총 상위 종목 평균 (자사 제외, 적자·N/A 제외)",
  };
  if (!industryCode && !peers.length) return out;

  if (industryCode) {
    try {
      const g = await fetchJson(
        "https://m.stock.naver.com/api/stocks/industry/" + encodeURIComponent(industryCode),
        5000
      );
      const gi = g.groupInfo || {};
      out.name = String(gi.name || "");
      out.total_count = gi.totalCount == null ? null : gi.totalCount;
      out.change_rate = numOrNull(gi.changeRate);
    } catch (e) {
      /* 무시 */
    }
  }

  const results = await Promise.all(
    peers.map(async (p) => {
      try {
        const d = await fetchJson(
          "https://m.stock.naver.com/api/stock/" + encodeURIComponent(p.code) + "/integration",
          5000
        );
        const vals = {};
        const ti = d.totalInfos || [];
        for (let i = 0; i < ti.length; i++) vals[ti[i].code] = ti[i].value;
        return {
          code: p.code,
          name: p.name,
          market_value: p.market_value,
          per: numOrNull(vals.per),
          pbr: numOrNull(vals.pbr),
        };
      } catch (e) {
        return null;
      }
    })
  );
  const rows = [];
  for (let i = 0; i < results.length; i++) if (results[i]) rows.push(results[i]);
  out.peers = rows;
  out.per = avgBlock(rows.map((r) => r.per));
  out.pbr = avgBlock(rows.map((r) => r.pbr));
  return out;
}

async function fetchFundamentals(code) {
  const infos = {};
  let integData = {};
  try {
    const integ = await fetchJson(
      "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/integration",
      7000
    );
    integData = integ;
    const list = integ.totalInfos || [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const k = item.code;
      if (k) {
        infos[k] = {
          label: item.key || k,
          value: item.value || "-",
          desc: item.valueDesc || "",
        };
      }
    }
  } catch (e) {
    /* 무시 */
  }

  const extrasPromise = Promise.all([
    fetchCompanyOverview(code),
    fetchIndustryCompare(code, integData),
  ]);

  let annual = { periods: [], rows: [] };
  let quarter = { periods: [], rows: [] };
  const wise = await fetchWisereport(code);
  if (wise && wise.annual && wise.annual.rows && wise.annual.rows.length) {
    annual = wise.annual;
    quarter = wise.quarter || { periods: [], rows: [] };
  } else {
    const eps = [
      ["annual", "annual"],
      ["quarter", "quarter"],
    ];
    for (let i = 0; i < eps.length; i++) {
      const key = eps[i][0];
      const ep = eps[i][1];
      try {
        const fin = await fetchJson(
          "https://m.stock.naver.com/api/stock/" +
            encodeURIComponent(code) +
            "/finance/" +
            ep,
          7000
        );
        const fi = fin.financeInfo || {};
        const cols = fi.trTitleList || [];
        const ps = [];
        for (let j = 0; j < cols.length; j++) {
          ps.push((cols[j].title || "") + (cols[j].isConsensus === "Y" ? "(E)" : ""));
        }
        const rs = [];
        const rowList = fi.rowList || [];
        for (let j = 0; j < rowList.length; j++) {
          const row = rowList[j];
          const cdict = row.columns || {};
          const vals = [];
          for (let k = 0; k < cols.length; k++) {
            const cell = cdict[cols[k].key];
            const v = cell && cell.value !== undefined && cell.value !== null ? cell.value : "-";
            vals.push(v);
          }
          rs.push({ title: row.title, vals: vals });
        }
        const packed = { periods: ps, rows: rs };
        if (key === "annual") annual = packed;
        else quarter = packed;
      } catch (e) {
        /* 무시 */
      }
    }
  }

  const extras = await extrasPromise;
  return {
    infos: infos,
    annual: annual,
    quarter: quarter,
    industry: extras[1],
    overview: extras[0],
  };
}

/**
 * 발견(스크리닝)용 1종목 분석.
 * finance/annual 한 번으로 매출·영업이익·ROE·PER·PBR을 모두 받아
 * Worker 무료 플랜의 서브리퀘스트 한도를 아낍니다.
 */
async function screenOne(stock) {
  try {
    const fin = await fetchJson(
      "https://m.stock.naver.com/api/stock/" +
        encodeURIComponent(stock.code) +
        "/finance/annual",
      8000
    );
    const fi = fin.financeInfo || {};
    const cols = fi.trTitleList || [];
    let latestKey = null;
    for (let i = 0; i < cols.length; i++) {
      if (cols[i].isConsensus !== "Y") latestKey = cols[i].key;
    }
    if (!latestKey && cols.length) latestKey = cols[cols.length - 1].key;

    let sales = 0;
    let op = 0;
    let roe = 0;
    let per = 0;
    let pbr = 0;
    const rowList = fi.rowList || [];
    for (let i = 0; i < rowList.length; i++) {
      const row = rowList[i];
      const cell = latestKey ? (row.columns || {})[latestKey] : null;
      const v = toFloat(cell ? cell.value : null);
      const t = row.title;
      if (t === "매출액") sales = v;
      else if (t === "영업이익") op = v;
      else if (t === "ROE") roe = v;
      else if (t === "PER") per = v;
      else if (t === "PBR") pbr = v;
    }

    if (!per || !pbr) {
      try {
        const integ = await fetchJson(
          "https://m.stock.naver.com/api/stock/" +
            encodeURIComponent(stock.code) +
            "/integration",
          6000
        );
        const inf = {};
        const list = integ.totalInfos || [];
        for (let i = 0; i < list.length; i++) {
          if (list[i].code) inf[list[i].code] = list[i].value;
        }
        if (!per) per = toFloat(inf.per);
        if (!pbr) pbr = toFloat(inf.pbr);
      } catch (e) {
        /* 무시 */
      }
    }

    return Object.assign({}, stock, {
      per: per,
      pbr: pbr,
      roe: roe,
      sales: sales,
      op: op,
      opm: sales > 0 ? Math.round((op / sales) * 1000) / 10 : 0,
    });
  } catch (e) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 엔드포인트 구현                                                      */
/* ------------------------------------------------------------------ */

async function apiPing() {
  return jsonResponse({
    ok: true,
    service: "실전 모의투자 시세 프록시",
    version: 1,
    time: kstHms(),
    now: new Date().toISOString(),
  });
}

async function apiQuotes(url) {
  const raw = url.searchParams.get("codes") || "";
  let codes = raw
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  codes = Array.from(new Set(codes)).slice(0, 80);
  if (!codes.length) {
    return jsonResponse({ quotes: {}, fetched_at: kstHms() });
  }
  const results = await Promise.all(codes.map((code) => fetchQuote(code)));
  const quotes = {};
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r && r.ok) quotes[r.code] = r;
  }
  return jsonResponse({ quotes: quotes, fetched_at: kstHms() });
}

async function apiStock(url, codeRaw) {
  const code = cleanCode(codeRaw);
  if (!code) return jsonResponse({ error: "종목코드가 올바르지 않아요." }, 400);
  const tf = url.searchParams.get("tf") || "day";
  const count = parseInt(url.searchParams.get("count") || "180", 10) || 180;
  const includeFund = (url.searchParams.get("fund") || "1") === "1";

  const tasks = [fetchQuote(code), fetchChartAuto(code, tf, count)];
  if (includeFund) tasks.push(fetchFundamentals(code));
  const results = await Promise.all(tasks);

  const quote = results[0];
  const chart = results[1];
  const fund = includeFund ? results[2] : null;

  if (!quote.ok) {
    return jsonResponse({ error: "시세를 불러오지 못했어요." }, 502);
  }
  return jsonResponse({
    quote: quote,
    chart: chart,
    fund: fund,
    fetched_at: kstHms(),
  });
}

async function apiChart(url, codeRaw) {
  const code = cleanCode(codeRaw);
  if (!code) return jsonResponse({ error: "종목코드가 올바르지 않아요." }, 400);
  const tf = url.searchParams.get("tf") || "day";
  const count = parseInt(url.searchParams.get("count") || "180", 10) || 180;
  const points = await fetchChartAuto(code, tf, count);
  const body = { code: code, tf: tf, points: points, fetched_at: kstHms() };
  if ((url.searchParams.get("dbg") || "") === "1") {
    body.debug = { yahoo_error: LAST_YAHOO_ERROR, bars: points.length };
  }
  return jsonResponse(body);
}

async function apiSearch(url) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return jsonResponse({ items: [] });
  try {
    const d = await fetchJson(
      "https://ac.stock.naver.com/ac?q=" + encodeURIComponent(q) + "&target=stock",
      7000
    );
    const items = [];
    const list = d.items || [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (it.nationCode === "KOR" && it.category === "stock") {
        items.push({
          code: it.code,
          name: it.name,
          market: it.typeName || it.typeCode || "",
        });
      }
    }
    return jsonResponse({ items: items.slice(0, 20) });
  } catch (e) {
    return jsonResponse({ items: [] });
  }
}

async function apiMarket(url) {
  let mkt = (url.searchParams.get("market") || "KOSPI").toUpperCase();
  if (mkt !== "KOSPI" && mkt !== "KOSDAQ") mkt = "KOSPI";
  const sort = url.searchParams.get("sort") || "marketValue";
  const map = {
    cap: "marketValue",
    marketValue: "marketValue",
    up: "up",
    down: "down",
    vol: "quantTop",
  };
  const ep = map[sort] || "marketValue";
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
  const pageSize = 40;
  const target =
    "https://m.stock.naver.com/api/stocks/" +
    ep +
    "/" +
    mkt +
    "?page=" +
    page +
    "&pageSize=" +
    pageSize;
  try {
    const d = await fetchJson(target, 8000);
    const stocks = [];
    const list = d.stocks || [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      stocks.push({
        code: s.itemCode,
        name: s.stockName,
        price: toInt(s.closePriceRaw || s.closePrice),
        change: toInt(s.compareToPreviousClosePriceRaw || s.compareToPreviousClosePrice),
        ratio: toFloat(s.fluctuationsRatio),
        marketCap: s.marketValueHangeul || "",
        volume: s.accumulatedTradingVolume || "",
        marketStatus: s.marketStatus || "",
      });
    }
    return jsonResponse({
      market: mkt,
      page: page,
      pageSize: pageSize,
      totalCount: d.totalCount || 0,
      stocks: stocks,
      fetched_at: kstHms(),
    });
  } catch (e) {
    return jsonResponse({ error: "종목 목록을 불러오지 못했어요." }, 502);
  }
}

async function apiSectors(url) {
  let kind = url.searchParams.get("kind") || "industry";
  if (kind !== "industry" && kind !== "theme") kind = "industry";
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  try {
    const d = await fetchJson(
      "https://m.stock.naver.com/api/stocks/" + kind + "?page=1&pageSize=100",
      8000
    );
    const groups = [];
    const list = d.groups || [];
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      const name = g.name || "";
      if (q && name.toLowerCase().indexOf(q) < 0) continue;
      groups.push({
        no: g.no,
        name: name,
        totalCount: g.totalCount || 0,
        changeRate: parseFloat(String(g.changeRate || "0").replace(/,/g, "")) || 0,
        riseCount: g.riseCount || 0,
        fallCount: g.fallCount || 0,
      });
    }
    return jsonResponse({ kind: kind, groups: groups });
  } catch (e) {
    return jsonResponse({ kind: kind, groups: [] });
  }
}

async function apiSectorDetail(url, kindRaw, noRaw) {
  let kind = kindRaw;
  if (kind !== "industry" && kind !== "theme") kind = "industry";
  const no = parseInt(noRaw, 10) || 0;
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
  const enrich = url.searchParams.get("enrich") === "1";
  try {
    const d = await fetchJson(
      "https://m.stock.naver.com/api/stocks/" +
        kind +
        "/" +
        no +
        "?page=" +
        page +
        "&pageSize=40",
      8000
    );
    let stocks = [];
    const list = d.stocks || [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      stocks.push({
        code: s.itemCode,
        name: s.stockName,
        price: toInt(s.closePriceRaw || s.closePrice),
        change: toInt(s.compareToPreviousClosePriceRaw || s.compareToPreviousClosePrice),
        ratio: toFloat(s.fluctuationsRatio),
        marketCap: s.marketValueHangeul || (s.marketValue && s.marketValue !== "N/A" ? s.marketValue + "억원" : ""),
        marketCapRaw: toInt(s.marketValueRaw),
        volume: s.accumulatedTradingValueKrwHangeul || "",
      });
    }
    if (enrich && stocks.length) {
      // 무료 플랜 서브리퀘스트(50) 한도 보호를 위해 최대 24종목까지 재무 지표를 붙입니다.
      const enriched = await Promise.all(stocks.slice(0, 24).map((s) => screenOne(s)));
      const merged = [];
      for (let i = 0; i < stocks.length; i++) {
        if (i < enriched.length && enriched[i]) merged.push(enriched[i]);
        else merged.push(stocks[i]);
      }
      stocks = merged;
    }
    const gi = d.groupInfo || {};
    return jsonResponse({
      kind: kind,
      no: no,
      name: gi.name || "",
      desc: d.themeDescription || "",
      totalCount: d.totalCount || stocks.length,
      page: page,
      stocks: stocks,
    });
  } catch (e) {
    return jsonResponse({ kind: kind, no: no, stocks: [], totalCount: 0, page: page });
  }
}

/* 발견 탭 캐시 (Worker 인스턴스 메모리, 5분) */
let DISCOVER_CACHE = { ts: 0, data: null };

async function apiDiscover() {
  const now = Date.now();
  if (DISCOVER_CACHE.data && now - DISCOVER_CACHE.ts < 300000) {
    return jsonResponse(DISCOVER_CACHE.data);
  }

  function pack(s) {
    return {
      code: s.itemCode,
      name: s.stockName,
      price: toInt(s.closePriceRaw || s.closePrice),
      change: toInt(s.compareToPreviousClosePriceRaw || s.compareToPreviousClosePrice),
      ratio: toFloat(s.fluctuationsRatio),
      marketCap: s.marketValueHangeul || "",
      tvRaw: toInt(s.accumulatedTradingValueRaw),
      tvText: s.accumulatedTradingValueKrwHangeul || "",
    };
  }

  const urls = {
    up_ks: "https://m.stock.naver.com/api/stocks/up/KOSPI?page=1&pageSize=15",
    up_kq: "https://m.stock.naver.com/api/stocks/up/KOSDAQ?page=1&pageSize=15",
    dn_ks: "https://m.stock.naver.com/api/stocks/down/KOSPI?page=1&pageSize=15",
    dn_kq: "https://m.stock.naver.com/api/stocks/down/KOSDAQ?page=1&pageSize=15",
    cap_ks: "https://m.stock.naver.com/api/stocks/marketValue/KOSPI?page=1&pageSize=30",
    cap_kq: "https://m.stock.naver.com/api/stocks/marketValue/KOSDAQ?page=1&pageSize=10",
  };
  const keys = Object.keys(urls);
  const fetched = {};
  const listResults = await Promise.all(
    keys.map((k) =>
      fetchJson(urls[k], 7000)
        .then((d) => (d.stocks || []).map(pack))
        .catch(() => [])
    )
  );
  for (let i = 0; i < keys.length; i++) fetched[keys[i]] = listResults[i];

  const byRatioDesc = (a, b) => b.ratio - a.ratio;
  const byRatioAsc = (a, b) => a.ratio - b.ratio;

  const gainers = fetched.up_ks.concat(fetched.up_kq).sort(byRatioDesc).slice(0, 15);
  const losers = fetched.dn_ks.concat(fetched.dn_kq).sort(byRatioAsc).slice(0, 15);
  const universe = fetched.cap_ks.concat(fetched.cap_kq);
  const topValue = universe.slice().sort((a, b) => b.tvRaw - a.tvRaw).slice(0, 15);

  const screened = [];
  const screenResults = await Promise.all(universe.map((s) => screenOne(s)));
  for (let i = 0; i < screenResults.length; i++) {
    if (screenResults[i]) screened.push(screenResults[i]);
  }

  const undervalued = screened
    .filter((x) => x.per > 0 && x.per <= 14 && x.pbr > 0 && x.pbr <= 1.5 && x.op > 0)
    .sort((a, b) => a.per + a.pbr * 5 - (b.per + b.pbr * 5))
    .slice(0, 20);

  const highSales = screened
    .filter((x) => x.sales > 0)
    .sort((a, b) => b.sales - a.sales)
    .slice(0, 20);

  const highRoe = screened
    .filter((x) => x.roe >= 10 && x.per > 0)
    .sort((a, b) => b.roe - a.roe)
    .slice(0, 20);

  const highPer = screened
    .filter((x) => x.per >= 20)
    .sort((a, b) => b.per - a.per)
    .slice(0, 20);

  let ipoList = [];
  try {
    const ipoRaw = await fetchJson(
      "https://m.stock.naver.com/api/stocks/ipo?page=1&pageSize=25",
      7000
    );
    const list = ipoRaw.ipoCoInfos || [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      ipoList.push({
        code: (it.itemCode || "").replace(/^A/, ""),
        name: it.itemName || "",
        biz: it.bizCategory || "",
        poPrice: it.poPrice || "",
        expStart: it.expectedPoStart || "",
        expEnd: it.expectedPoEnd || "",
        poStart: ymd8(it.poStartDate),
        poEnd: ymd8(it.poEndDate),
        listedDate: ymd8(it.listedDueDate || it.listedDate),
        instComp: it.instituteCompRate || "",
        status: it.poStatus || "",
      });
    }
  } catch (e) {
    /* 무시 */
  }

  const payload = {
    gainers: gainers,
    losers: losers,
    top_value: topValue,
    undervalued: undervalued,
    high_sales: highSales,
    high_roe: highRoe,
    high_per: highPer,
    ipo: ipoList,
    screened_count: screened.length,
    fetched_at: kstHms(),
  };
  DISCOVER_CACHE = { ts: now, data: payload };
  return jsonResponse(payload);
}

function ymd8(v) {
  const s = String(v || "").replace(/[^0-9]/g, "");
  return s.length === 8 ? s.slice(0, 4) + "." + s.slice(4, 6) + "." + s.slice(6, 8) : String(v || "");
}

async function apiDisclosures(url, codeRaw) {
  const code = cleanCode(codeRaw);
  if (!code) return jsonResponse({ error: "종목코드가 올바르지 않아요." }, 400);
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);

  const pageUrl = (p, size) =>
    "https://m.stock.naver.com/api/stock/" +
    encodeURIComponent(code) +
    "/disclosure?page=" +
    p +
    "&pageSize=" +
    size;

  function mapItem(it) {
    return {
      id: String(it.disclosureId),
      title: it.title || "",
      datetime: String(it.datetime || "").slice(0, 16).replace("T", " "),
      author: it.author || "",
    };
  }

  try {
    if (q) {
      const matched = [];
      for (let p = 1; p <= 5; p++) {
        const arr = await fetchJson(pageUrl(p, 30), 7000);
        if (!arr || !arr.length) break;
        for (let i = 0; i < arr.length; i++) {
          const title = arr[i].title || "";
          if (title.toLowerCase().indexOf(q) >= 0) matched.push(mapItem(arr[i]));
        }
        if (matched.length >= 30) break;
      }
      return jsonResponse({ items: matched.slice(0, 30), page: 1, has_more: false });
    }
    const arr = await fetchJson(pageUrl(page, 20), 7000);
    const items = [];
    const list = arr || [];
    for (let i = 0; i < list.length; i++) items.push(mapItem(list[i]));
    return jsonResponse({ items: items, page: page, has_more: items.length === 20 });
  } catch (e) {
    return jsonResponse({ items: [], page: page, has_more: false });
  }
}

async function apiDisclosureDetail(codeRaw, idRaw) {
  const code = cleanCode(codeRaw);
  const id = String(idRaw || "").replace(/[^0-9]/g, "");
  if (!code || !id) return jsonResponse({ error: "잘못된 공시 요청이에요." }, 400);
  try {
    const d = await fetchJson(
      "https://m.stock.naver.com/api/stock/" +
        encodeURIComponent(code) +
        "/disclosure/" +
        id,
      8000
    );
    const disc = d.disclosure || {};
    const rawHtml = disc.contents || "";
    const clean = rawHtml.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "");
    return jsonResponse({
      id: id,
      datetime: String(disc.datetime || "").slice(0, 16).replace("T", " "),
      html: clean.slice(0, 150000),
    });
  } catch (e) {
    return jsonResponse({ error: "공시 원문을 불러오지 못했어요." }, 502);
  }
}

/* ------------------------------------------------------------------ */
/* 라우터                                                              */
/* ------------------------------------------------------------------ */

const STATUS_PAGE = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>모의투자 시세 프록시</title>
<style>
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0e14;color:#f3f5fa;
      font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif;padding:24px}
 .card{max-width:520px;background:#161922;border:1px solid rgba(255,255,255,.08);border-radius:20px;padding:26px}
 h1{margin:0 0 6px;font-size:20px}
 .ok{display:inline-flex;align-items:center;gap:8px;color:#34d399;font-weight:700;font-size:13px;margin-bottom:10px}
 .dot{width:9px;height:9px;border-radius:50%;background:#34d399;box-shadow:0 0 10px #34d399}
 p{color:#8b94a8;font-size:13px;line-height:1.6;margin:8px 0}
 code{background:#1e222e;padding:2px 6px;border-radius:6px;font-size:12px;color:#a78bfa}
 a{color:#fbbf24}
</style></head><body>
<div class="card">
  <div class="ok"><span class="dot"></span>시세 프록시 정상 동작 중</div>
  <h1>📈 실전 모의투자 프록시</h1>
  <p>이 주소를 아이패드 앱의 <b>⚙️ 시세 서버 연결</b>에 입력하세요.</p>
  <p>연결 테스트: <a href="/api/ping">/api/ping</a></p>
  <p>제공 API: <code>/api/quotes</code> <code>/api/stock/005930</code> <code>/api/chart/005930</code>
     <code>/api/market</code> <code>/api/sectors</code> <code>/api/sector/industry/1</code>
     <code>/api/discover</code> <code>/api/disclosures/005930</code> <code>/api/search</code></p>
</div></body></html>`;

async function handleRequest(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  let path = url.pathname;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);

  if (path === "" || path === "/" || path === "/index.html") {
    return new Response(STATUS_PAGE, {
      status: 200,
      headers: Object.assign(
        { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        CORS_HEADERS
      ),
    });
  }

  if (path === "/api/ping") return await apiPing();
  if (path === "/api/quotes") return await apiQuotes(url);
  if (path === "/api/market") return await apiMarket(url);
  if (path === "/api/sectors") return await apiSectors(url);
  if (path === "/api/discover") return await apiDiscover();
  if (path === "/api/search") return await apiSearch(url);

  let m = path.match(/^\/api\/stock\/([^/]+)$/);
  if (m) return await apiStock(url, m[1]);

  m = path.match(/^\/api\/chart\/([^/]+)$/);
  if (m) return await apiChart(url, m[1]);

  m = path.match(/^\/api\/sector\/([^/]+)\/([^/]+)$/);
  if (m) return await apiSectorDetail(url, m[1], m[2]);

  m = path.match(/^\/api\/disclosures\/([^/]+)$/);
  if (m) return await apiDisclosures(url, m[1]);

  m = path.match(/^\/api\/disclosure\/([^/]+)\/([^/]+)$/);
  if (m) return await apiDisclosureDetail(m[1], m[2]);

  if (path.indexOf("/api/") === 0) {
    return jsonResponse({ error: "지원하지 않는 API 주소예요: " + path }, 404);
  }

  return textResponse("Not found", 404);
}

export default {
  async fetch(request) {
    try {
      return await handleRequest(request);
    } catch (e) {
      return jsonResponse(
        { error: "프록시 내부 오류가 발생했어요.", detail: String(e && e.message ? e.message : e) },
        500
      );
    }
  },
};
