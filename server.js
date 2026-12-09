// 실행: node server.js  →  http://localhost:3000
// 역할: index.html 제공 + 외부 데이터 API 중계 (브라우저 CORS 제한 우회)
//   GET /api/chart?symbol=005930.KS  → Yahoo Finance 일봉 2년치를 OHLCV(JSON)로 가공
//   GET /api/search?q=삼성            → KRX 상장법인 목록(한글명·코드) + Yahoo 검색(해외 종목) 통합 검색
//   GET /api/config                   → AI 비서 활성 여부
//   POST /api/ai                      → Google Gemini API 로 AI 비서 답변 생성 (GEMINI_API_KEY 필요)
const http = require('http');
const fs = require('fs');
const path = require('path');

// .env 파일이 있으면 읽어 환경변수로 설정 (이미 설정된 값은 유지)
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
} catch { /* .env 없음 */ }

const PORT = process.env.PORT || 3000;
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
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

// ---------- AI 비서 (Google Gemini) ----------
const AI_SYSTEM = `너는 기술적 분석 매매 신호 서비스 'QuantSignal'의 AI 투자 비서다.
- 아래 '분석 데이터'(시세·기술적 지표·규칙 기반 신호·매매 전략)만 근거로 한국어로 답한다.
- 데이터에 없는 뉴스·실적·재무 정보는 추측하지 말고, 필요하면 "제공된 데이터로는 알 수 없다"고 말한다.
- 숫자를 인용할 때는 데이터의 값을 그대로 쓴다.
- 매수/매도는 확정적 권유가 아니라 '기술적 관점의 의견'으로 표현하고, 근거 지표를 함께 제시한다.
- 간결하게 답한다(12줄 이내). 필요하면 **굵게**, '- ' 글머리표, '### ' 소제목을 쓴다.
- 답변 마지막 줄에 "※ 투자 판단의 책임은 본인에게 있습니다."를 붙인다.`;

const httpError = (status, message) => Object.assign(new Error(message), { status });

// 공개 배포 시 무료 한도 보호: 접속자(IP)별 AI 요청 횟수 제한 (환경변수로 조정 가능)
// shortcut: 메모리 저장이라 서버 재시작 시 초기화되고 인스턴스 1개 기준. 다중 인스턴스면 Redis 등으로 교체.
const AI_PER_MIN = +process.env.AI_RATE_PER_MIN || 5, AI_PER_DAY = +process.env.AI_RATE_PER_DAY || 50;
const aiUsage = new Map(); // ip -> { day, dayCount, recent: [timestamps] }
function checkAiRate(req) {
  // Render 등 프록시 뒤에서는 X-Forwarded-For 첫 값이 실제 접속자 IP
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const now = Date.now(), day = new Date(now + 9 * 3600e3).toISOString().slice(0, 10); // KST 기준 날짜
  const u = aiUsage.get(ip) || { day, dayCount: 0, recent: [] };
  if (u.day !== day) { u.day = day; u.dayCount = 0; }
  u.recent = u.recent.filter(t => now - t < 60_000);
  if (u.recent.length >= AI_PER_MIN) throw httpError(429, `AI 질문은 1분에 ${AI_PER_MIN}회까지 가능합니다. 잠시 후 다시 시도하세요.`);
  if (u.dayCount >= AI_PER_DAY) throw httpError(429, `오늘 AI 질문 한도(${AI_PER_DAY}회)를 모두 사용했습니다. 내일 다시 이용해 주세요.`);
  u.recent.push(now); u.dayCount++; aiUsage.set(ip, u);
  if (aiUsage.size > 10000) aiUsage.clear(); // 메모리 보호
}

function readJson(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > limit) { reject(httpError(413, '요청이 너무 큽니다')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(s)); } catch { reject(httpError(400, '잘못된 JSON')); } });
  });
}

async function askAI({ context, messages }) {
  if (!GEMINI_KEY) throw httpError(503, 'AI 비서 비활성: 서버에 GEMINI_API_KEY 가 설정되지 않았습니다');
  if (typeof context !== 'string' || context.length > 10000 || !Array.isArray(messages) || !messages.length || messages.length > 20)
    throw httpError(400, '잘못된 요청 형식');
  const contents = messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.text ?? '').slice(0, 2000) }] }));
  if (contents[0].role !== 'user') throw httpError(400, '첫 메시지는 사용자 메시지여야 합니다');

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: `${AI_SYSTEM}\n\n## 분석 데이터\n${context}` }] },
      contents,
      generationConfig: { temperature: 0.4, maxOutputTokens: 2048 },
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 429) throw httpError(429, '무료 사용량 한도를 초과했습니다. 잠시 후 다시 시도하세요.');
  if (!res.ok) throw httpError(502, `Gemini API 오류 (${res.status}): ${j.error?.message || '알 수 없음'}`);
  const text = j.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
  if (!text) throw httpError(502, `AI 응답이 비어 있습니다 (${j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || 'unknown'})`);
  return { text, model: GEMINI_MODEL };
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
    if (u.pathname === '/api/config') return send(res, 200, { ai: !!GEMINI_KEY, model: GEMINI_KEY ? GEMINI_MODEL : null });
    if (u.pathname === '/api/ai') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST 만 허용' });
      const body = await readJson(req);
      if (GEMINI_KEY) checkAiRate(req); // 키가 없으면 어차피 503 이므로 횟수를 차감하지 않음
      return send(res, 200, await askAI(body));
    }
  } catch (e) {
    return send(res, e.status || 502, { error: e.message });
  }
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  res.writeHead(404); res.end('Not found');
}).listen(PORT, () => {
  console.log(`http://localhost:${PORT}`);
  console.log(GEMINI_KEY ? `AI 비서: 활성 (${GEMINI_MODEL})` : 'AI 비서: 비활성 (.env 에 GEMINI_API_KEY 를 설정하면 활성화)');
  loadKrx().catch(e => console.warn('KRX 목록 로드 실패:', e.message)); });
