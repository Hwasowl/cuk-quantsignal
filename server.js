// 실행: node server.js  →  http://localhost:3000
// 역할: index.html 제공 + 외부 데이터 API 중계 (브라우저 CORS 제한 우회)
//   GET /api/chart?symbol=005930.KS  → Yahoo Finance 일봉 2년치를 OHLCV(JSON)로 가공
//   GET /api/search?q=삼성            → KRX 상장법인 목록(한글명·코드) + Yahoo 검색(해외 종목) 통합 검색
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const UA = { 'User-Agent': 'Mozilla/5.0' };
const TTL = 5 * 60 * 1000;
const chartCache = new Map(); // symbol -> { at, body }; 같은 종목 5분 내 재요청은 외부 API 호출 생략

// ---------- KRX 상장법인 목록 (KIND) : 서버 기동 후 최초 1회 로드 ----------
let krxPromise = null;
function loadKrx() {
  krxPromise ??= (async () => {
    const out = [];
    for (const [type, suffix, exchange] of [['stockMkt', '.KS', 'KOSPI'], ['kosdaqMkt', '.KQ', 'KOSDAQ']]) {
      const res = await fetch(`https://kind.krx.co.kr/corpgeneral/corpList.do?method=download&marketType=${type}`, { headers: UA });
      if (!res.ok) throw new Error(`KRX ${res.status}`);
      const html = new TextDecoder('euc-kr').decode(await res.arrayBuffer());
      for (const m of html.matchAll(/<tr>\s*<td>([^<]+)<\/td>[\s\S]*?<td[^>]*>([0-9A-Z]{6})<\/td>\s*<td>([^<]*)<\/td>/g))
        out.push({ symbol: m[2] + suffix, code: m[2], name: m[1].trim(), exchange, sector: m[3].trim() });
    }
    console.log(`KRX 종목 ${out.length}개 로드`);
    return out;
  })().catch(e => { krxPromise = null; throw e; }); // 실패 시 다음 요청에서 재시도
  return krxPromise;
}

async function search(q) {
  const ql = q.toLowerCase();
  const krx = await loadKrx().catch(() => []);
  const local = krx
    .filter(s => s.name.toLowerCase().includes(ql) || s.code.startsWith(q))
    .sort((a, b) => (b.name.toLowerCase().startsWith(ql) - a.name.toLowerCase().startsWith(ql)) || a.name.length - b.name.length || a.code.localeCompare(b.code)) // shortcut: 시가총액 데이터가 없어 코드 순(오래된 대형주 우선)으로 근사
    .slice(0, 8);

  let remote = [];
  if (/^[\x20-\x7e]+$/.test(q)) { // Yahoo 검색은 영문/숫자만 지원
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`, { headers: UA });
      remote = ((await r.json()).quotes || [])
        .filter(x => ['EQUITY', 'ETF', 'INDEX'].includes(x.quoteType))
        .map(x => {
          const k = krx.find(s => s.symbol === x.symbol); // 국내 종목은 한글명으로 표시
          return k || { symbol: x.symbol, name: x.longname || x.shortname || x.symbol, exchange: x.exchDisp || x.exchange, sector: x.quoteType === 'ETF' ? 'ETF' : (x.sector || '') };
        });
    } catch { /* 해외 검색 실패 시 국내 결과만 반환 */ }
  }
  const seen = new Set();
  return [...local, ...remote].filter(s => !seen.has(s.symbol) && seen.add(s.symbol)).slice(0, 12);
}

async function getChart(symbol) {
  const hit = chartCache.get(symbol);
  if (hit && Date.now() - hit.at < TTL) return hit.body;

  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d`, { headers: UA });
  if (res.status === 404) throw Object.assign(new Error('존재하지 않는 종목'), { status: 404 });
  if (!res.ok) throw new Error(`Yahoo API ${res.status}`);
  const r = (await res.json()).chart?.result?.[0];
  if (!r?.timestamp) throw Object.assign(new Error('시세 데이터 없음'), { status: 404 });

  const q = r.indicators.quote[0], off = r.meta.gmtoffset * 1000;
  const candles = r.timestamp
    .map((t, i) => ({
      time: new Date(t * 1000 + off).toISOString().slice(0, 10),
      open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] ?? 0,
    }))
    .filter(c => c.open != null && c.close != null && c.high != null && c.low != null); // 휴장일·결측 제거

  const krx = /\.(KS|KQ)$/.test(symbol) ? (await loadKrx().catch(() => [])).find(s => s.symbol === symbol) : null;
  const body = JSON.stringify({
    symbol,
    name: krx?.name || r.meta.longName || r.meta.shortName || symbol,
    exchange: krx?.exchange || r.meta.fullExchangeName || r.meta.exchangeName,
    sector: krx?.sector || '',
    currency: r.meta.currency,
    source: 'Yahoo Finance',
    fetchedAt: new Date().toISOString(),
    candles,
  });
  chartCache.set(symbol, { at: Date.now(), body });
  return body;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/api/chart') {
      const symbol = (u.searchParams.get('symbol') || '').toUpperCase();
      if (!/^[A-Z0-9.^=-]{1,15}$/.test(symbol)) return send(res, 400, { error: '잘못된 종목 코드' });
      return send(res, 200, await getChart(symbol));
    }
    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q || q.length > 30) return send(res, 400, { error: '검색어는 1~30자' });
      return send(res, 200, await search(q));
    }
  } catch (e) {
    return send(res, e.status || 502, { error: e.message });
  }
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  res.writeHead(404); res.end('Not found');
}).listen(PORT, () => { console.log(`http://localhost:${PORT}`); loadKrx().catch(e => console.warn('KRX 목록 로드 실패:', e.message)); });
