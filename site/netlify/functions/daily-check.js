// 매일 자동 점검 (Netlify 예약 함수: netlify.toml의 schedule, 매일 오전 9시)
// DB 점검 함수(sql/26 daily_health_check)를 서버 키로 불러 이상 항목이 있으면 담당자 휴대폰으로 문자를 보낸다.
// - 이상이 없으면 보내지 않는다. 매달 1일에는 "이상 없음"을 한 번 보내 점검이 멈추지 않았는지 알 수 있게 한다.
// - 같은 날 여러 번 실행돼도 문자는 하루 한 번만(DB의 first_run_today) 보낸다.
// - 문자에는 항목 이름·건수만 들어간다(개인정보 없음). 점검 함수 자체가 실패해도 그 사실을 문자로 알린다.
// - 이 함수는 주소(/api/daily-check)로도 불릴 수 있으므로, 예약 시각(한국시간 오전 9:00~9:29)에만 동작한다.
//   그 밖의 시각에 누가 부르면 아무것도 하지 않는다(점검을 미리 실행해 그날 문자를 막거나, 문자를 많이 보내게 하는 것을 방지).
// 필요한 Netlify 환경변수: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SOLAPI_API_KEY, SOLAPI_API_SECRET,
//   ALERT_SENDER(솔라피에 등록한 발신번호), ALERT_PHONE(받을 휴대폰 번호, 여러 명이면 쉼표로 구분)
//   발신번호는 SOLAPI_SENDER와 따로 둔다: SOLAPI_SENDER를 넣으면 신청 알림톡이 실패할 때 문자로 대신 보내는 기존 동작이 켜지기 때문.
//   ALERT_SENDER가 없으면 SOLAPI_SENDER를 쓴다.
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SOLAPI_SEND_URL = 'https://api.solapi.com/messages/v4/send';
const MAX_TEXT = 900; // 긴 문자(LMS) 한도(2,000바이트) 안에 들어가게 자른다

function kst(date) {
  const d = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return { day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}
function inScheduleWindow(now) {
  const t = kst(now);
  return t.hour === 9 && t.minute < 30;
}
let errorAlertSent = false; // 점검 실패 문자는 같은 실행 환경에서 한 번만

function digits(v) {
  return String(v || '').replace(/\D/g, '');
}

// 보낼 문자 내용. 보낼 필요가 없으면 null
function buildText(result, now = new Date()) {
  if (result.error) return errorAlertSent ? null : `[교육센터 점검] 점검 실행 실패\n${result.error}\nNetlify 함수 로그를 확인해 주세요.`;
  if (!result.first_run_today) return null; // 오늘 이미 실행됨(문자도 이미 판단함)
  const problems = Array.isArray(result.problems) ? result.problems : [];
  if (problems.length === 0) {
    return kst(now).day === 1 ? '[교육센터 점검] 이번 달 1일 점검: 이상 없음 (매일 자동 점검 중)' : null;
  }
  const lines = problems.map((p, i) => `${i + 1}) ${p.item}: ${p.detail}`);
  let text = `[교육센터 점검] 확인 필요 ${problems.length}건\n${lines.join('\n')}\n자세한 확인: SQL Editor에서 check_security`;
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT - 3) + '...';
  return text;
}

async function sendSms(text) {
  const key = process.env.SOLAPI_API_KEY;
  const secret = process.env.SOLAPI_API_SECRET;
  const from = digits(process.env.ALERT_SENDER || process.env.SOLAPI_SENDER);
  const toList = String(process.env.ALERT_PHONE || '').split(',').map(digits).filter(Boolean);
  if (!key || !secret || !from || toList.length === 0) {
    console.error('daily-check: SMS settings missing (SOLAPI_API_KEY/SECRET, ALERT_SENDER, ALERT_PHONE)');
    return { sent: 0, failed: toList.length || 1 };
  }
  let sent = 0;
  let failed = 0;
  for (const to of toList) {
    const date = new Date().toISOString();
    const salt = crypto.randomBytes(16).toString('hex');
    const signature = crypto.createHmac('sha256', secret).update(date + salt).digest('hex');
    try {
      const res = await fetch(SOLAPI_SEND_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `HMAC-SHA256 apiKey=${key}, date=${date}, salt=${salt}, signature=${signature}`
        },
        body: JSON.stringify({ message: { to, from, text } })
      });
      if (res.ok) sent++;
      else { failed++; console.error('daily-check: SMS send failed: HTTP', res.status); }
    } catch (e) {
      failed++;
      console.error('daily-check: SMS send error:', e.name);
    }
  }
  return { sent, failed };
}

async function runCheck() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return { error: '서버 키 설정 없음' };
  try {
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc('daily_health_check');
    if (error) {
      console.error('daily-check: rpc error', error.code || '', error.message || '');
      return { error: `DB 점검 함수 오류(${error.code || '알 수 없음'})` };
    }
    return data || { error: 'DB 점검 결과 없음' };
  } catch (e) {
    console.error('daily-check: rpc exception', e.name);
    return { error: 'DB 연결 실패' };
  }
}

async function main(now) {
  if (!inScheduleWindow(now)) return { skipped: true };
  const result = await runCheck();
  const problems = Array.isArray(result.problems) ? result.problems.length : null;
  const text = buildText(result, now);
  const sms = text ? await sendSms(text) : { sent: 0, failed: 0 };
  if (result.error && text) errorAlertSent = true;
  // 로그에는 건수만 남긴다
  console.log('daily-check:', JSON.stringify({ day: result.day, first: result.first_run_today, problems, error: !!result.error, sms }));
  return { skipped: false, problems, sms };
}

exports.handler = async () => {
  await main(new Date());
  return { statusCode: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify({ ok: true }) };
};

exports._test = { main, buildText, resetErrorFlag: () => { errorAlertSent = false; } };
