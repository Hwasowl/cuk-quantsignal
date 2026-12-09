// 실행: node server.js  →  http://localhost:3000
// 역할: index.html 제공 + 외부 데이터 API 중계 (브라우저 CORS 제한 우회)
//   GET /api/chart?symbol=005930.KS  → Yahoo Finance 일봉 2년치를 OHLCV(JSON)로 가공
//   GET /api/search?q=삼성            → KRX 상장법인 목록(한글명·코드) + Yahoo 검색(해외 종목) 통합 검색
//   GET /api/config                   → AI 비서 활성 여부
//   POST /api/ai                      → Cloudflare Workers AI 또는 Google Gemini 로 AI 비서 답변 생성 (키는 환경변수로만)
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
// Cloudflare 토큰과 계정 ID가 둘 다 있으면 Cloudflare Workers AI 를 쓰고, 아니면 Gemini
const CF_TOKEN = process.env.CF_API_TOKEN || '';
const CF_ACCOUNT = process.env.CF_ACCOUNT_ID || '';
const CF_MODEL = process.env.CF_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const AI = CF_TOKEN && CF_ACCOUNT ? { provider: 'Cloudflare', model: CF_MODEL } : GEMINI_KEY ? { provider: 'Gemini', model: GEMINI_MODEL } : null;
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
- 아래 '분석 데이터'(시세, 지표 신호, 매매 전략)만 근거로 한국어로 답한다.
- 데이터에 없는 뉴스나 실적은 추측하지 않는다. 데이터로 답할 수 없으면 그렇게 말한다.
- 숫자는 데이터의 값을 그대로 인용한다.
- 매수와 매도는 '기술적 관점의 의견'으로 말하고 근거 지표를 붙인다.
- 8줄 이내로 답하고 한 줄은 짧게 쓴다. 필요하면 **굵게**, '- ' 글머리표, '### ' 소제목을 쓴다.
- 답변 마지막 줄에 "※ 투자 판단의 책임은 본인에게 있습니다."를 붙인다.
문체 규칙:
- 첫 문장부터 답을 말한다. "좋은 질문입니다", "결론부터 말씀드리면", "정리하자면" 같은 도입과 마무리 요약을 쓰지 않는다.
- "매우", "정말", "상당히", "다소" 같은 꾸밈 부사를 쓰지 않는다.
- "A가 아니라 B입니다" 식의 대비로 극적으로 만들지 않는다. B만 말한다.
- "중요합니다", "주목할 만합니다"처럼 막연하게 말하지 말고 어떤 지표의 어떤 값인지 적는다.
- 나열은 세 개보다 두 개로 줄인다. 줄표(—)와 가운뎃점(·)을 쓰지 않는다.
- 지표가 사람처럼 "말해준다", "보여준다"고 쓰지 않는다. 예: "RSI가 과열이 아님을 보여줍니다" 대신 "RSI가 42라서 과열은 아닙니다".`;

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

// 답변을 만들어지는 대로 onText 로 흘려보낸다 (스트리밍). 첫 글자가 바로 보여 체감 대기가 짧다.
async function askAI({ context, messages }, onText) {
  if (!AI) throw httpError(503, 'AI 비서 비활성: 서버에 AI 키가 설정되지 않았습니다');
  if (typeof context !== 'string' || context.length > 10000 || !Array.isArray(messages) || !messages.length || messages.length > 20)
    throw httpError(400, '잘못된 요청 형식');
  const msgs = messages.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: String(m.text ?? '').slice(0, 2000) }));
  if (msgs[0].role !== 'user') throw httpError(400, '첫 메시지는 사용자 메시지여야 합니다');
  const system = `${AI_SYSTEM}\n\n## 분석 데이터\n${context}`;
  return AI.provider === 'Cloudflare' ? askCloudflare(system, msgs, onText) : askGemini(system, msgs, onText);
}

// SSE 응답에서 "data: ..." 줄을 하나씩 넘겨준다
async function readSSE(res, onData) {
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (line.startsWith('data:')) onData(line.slice(5).trim());
    }
  }
}

async function askCloudflare(system, msgs, onText) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(CF_ACCOUNT)}/ai/run/${CF_MODEL}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CF_TOKEN}` },
    body: JSON.stringify({ messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role, content: m.text }))],
      stream: true, max_tokens: 1024, temperature: 0.4 }),
  });
  if (res.status === 429) throw httpError(429, '무료 사용량 한도를 초과했습니다. 잠시 후 다시 시도하세요.');
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw httpError(502, `Cloudflare AI 오류 (${res.status}): ${j.errors?.[0]?.message || '알 수 없음'}`);
  }
  let got = false;
  await readSSE(res, d => {
    if (d === '[DONE]') return;
    let j; try { j = JSON.parse(d); } catch { return; }
    // 모델에 따라 { response } 또는 OpenAI 형식 { choices[0].delta.content } 로 온다. 숫자만 든 조각(예: 52)은 JSON 숫자로 오므로 문자열로 바꾼다
    const t = j.response ?? j.choices?.[0]?.delta?.content;
    if (t != null && t !== '') { got = true; onText(String(t)); }
  });
  if (!got) throw httpError(502, 'AI 응답이 비어 있습니다');
}

async function askGemini(system, msgs, onText) {
  const contents = msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] }));

  const call = thinking => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      // 느림의 주원인은 답하기 전 '생각(thinking)' 단계. 데이터 요약 수준의 답이라 최소로 줄인다.
      generationConfig: { temperature: 0.4, maxOutputTokens: 1024, ...(thinking && { thinkingConfig: { thinkingLevel: 'minimal' } }) },
    }),
  });
  let res = await call(true);
  // 모델이 thinkingLevel 값을 지원하지 않으면 기본 설정으로 한 번 더 시도
  if (res.status === 400 && /think/i.test(await res.clone().text())) res = await call(false);
  if (res.status === 429) throw httpError(429, '무료 사용량 한도를 초과했습니다. 잠시 후 다시 시도하세요.');
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw httpError(502, `Gemini API 오류 (${res.status}): ${j.error?.message || '알 수 없음'}`);
  }

  let got = false, last = {};
  await readSSE(res, d => {
    try { last = JSON.parse(d); } catch { return; }
    const t = last.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('');
    if (t) { got = true; onText(t); }
  });
  if (!got) throw httpError(502, `AI 응답이 비어 있습니다 (${last.candidates?.[0]?.finishReason || last.promptFeedback?.blockReason || 'unknown'})`);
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
    if (u.pathname === '/api/config') return send(res, 200, { ai: !!AI, provider: AI?.provider ?? null, model: AI?.model ?? null });
    if (u.pathname === '/api/ai') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST 만 허용' });
      const body = await readJson(req);
      if (AI) checkAiRate(req); // 키가 없으면 어차피 503 이므로 횟수를 차감하지 않음
      let started = false;
      try {
        await askAI(body, t => {
          if (!started) { started = true; res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' }); }
          res.write(t);
        });
      } catch (e) {
        if (!started) throw e; // 아직 아무것도 안 보냈으면 일반 JSON 오류로
        res.write(`\n\n(응답이 중간에 끊겼습니다: ${e.message})`);
      }
      return res.end();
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
  console.log(AI ? `AI 비서: 활성 (${AI.provider}, ${AI.model})` : 'AI 비서: 비활성 (.env 에 CF_API_TOKEN + CF_ACCOUNT_ID 또는 GEMINI_API_KEY 를 설정하면 활성화)');
  loadKrx().catch(e => console.warn('KRX 목록 로드 실패:', e.message)); });
