#!/usr/bin/env bash
# 실제 PostgreSQL에서 접근 규칙(RLS)·함수 권한·동시 요청 제한·파기 기준을 확인하는 테스트.
# 운영 DB가 아니라 이 스크립트가 만드는 임시 DB에서만 실행된다(끝나면 삭제).
# 필요: PostgreSQL 14 이상(initdb, pg_ctl, psql). 실행: bash tests/db/run.sh  (site 폴더에서)
# 주의: Supabase를 흉내 낸 것이라 Supabase Auth(MFA 등록·해제 규칙)는 확인하지 못한다.
set -euo pipefail
cd "$(dirname "$0")/../.."
PGBIN="${PGBIN:-$(dirname "$(command -v initdb 2>/dev/null || echo /usr/lib/postgresql/16/bin/initdb)")}"
TMP="$(mktemp -d)"
PORT="${PGPORT_TEST:-55432}"
cleanup() { "$PGBIN/pg_ctl" -D "$TMP/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
"$PGBIN/initdb" -D "$TMP/data" -U postgres -A trust -E UTF8 --locale=C.UTF-8 >/dev/null
"$PGBIN/pg_ctl" -D "$TMP/data" -o "-p $PORT -k $TMP -c listen_addresses='' -c max_connections=100" -l "$TMP/log" -w start >/dev/null
export PGOPTIONS="-c client_min_messages=warning"
PSQL=("$PGBIN/psql" -h "$TMP" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -q -X)
# 옛 SQL(01~11)은 실행 금지 줄(ARCHIVE_GUARD)이 있다. 이 시험은 운영 DB가 거쳐 온 과정을 재현하려고 그 줄을 빼고 실행한다.
run_sql() { sed -e '/CREATE EXTENSION IF NOT EXISTS pg_cron/d' -e '/ARCHIVE_GUARD/d' "$1" | "${PSQL[@]}" -o /dev/null; }

fail=0
pass() { echo "  통과: $1"; }
bad() { echo "  실패: $1"; fail=1; }

# 1) 운영 DB가 거쳐 온 순서대로 만든다 (01의 옛 규칙이 남은 최악의 경우 포함)
"${PSQL[@]}" -f tests/db/supabase_stub.sql -o /dev/null
run_sql ../supabase_schema.sql
for f in sql/01_setup.sql sql/03_add_apply_function.sql sql/04_apply_list_view.sql sql/05_admin_only_policies.sql \
         sql/06_apply_validation.sql sql/07_admin_require_mfa.sql sql/08_lookup_applications.sql \
         sql/09_admin_delete_application.sql sql/10_apply_server_only.sql sql/11_purge_old_applications.sql; do
  run_sql "$f"
done
"${PSQL[@]}" -f tests/db/fixtures.sql -o /dev/null

# 동시 요청: 같은 전화번호로 N개를 같은 순간에 보낸다. 성공 건수를 돌려준다.
concurrent_apply() {
  local n=$1 phone=$2 start
  start=$("${PSQL[@]}" -At -c "SELECT (clock_timestamp() + interval '1.5 seconds')::text")
  for i in $(seq 1 "$n"); do
    ( "${PSQL[@]}" -At -c "SELECT pg_sleep(greatest(0, extract(epoch FROM '$start'::timestamptz - clock_timestamp())))" -o /dev/null \
        -c "SET ROLE service_role" \
        -c "SELECT public.atomic_course_apply('11111111-1111-1111-1111-111111111111', 'req-$phone-$i', '회사', '123-45-67890', '', '', '동시$i', '$phone', 'c$i@example.com', true, NULL, NULL)" \
        >/dev/null 2>&1 && echo ok || echo no ) > "$TMP/r$i" &
  done
  wait
  cat "$TMP"/r* | grep -c '^ok$' || true
  rm -f "$TMP"/r*
}
concurrent_lookup() {
  local n=$1 phone=$2 start
  start=$("${PSQL[@]}" -At -c "SELECT (clock_timestamp() + interval '1.5 seconds')::text")
  for i in $(seq 1 "$n"); do
    ( "${PSQL[@]}" -At -c "SELECT pg_sleep(greatest(0, extract(epoch FROM '$start'::timestamptz - clock_timestamp())))" -o /dev/null \
        -c "SET ROLE service_role" \
        -c "SELECT count(*) FROM public.lookup_my_applications('홍길동', '$phone', 'x@example.com')" \
        >/dev/null 2>&1 && echo ok || echo no ) > "$TMP/r$i" &
  done
  wait
  cat "$TMP"/r* | grep -c '^ok$' || true
  rm -f "$TMP"/r*
}

echo "[적용 전] 옛 함수(sql/06·08)의 동시 요청 제한 (제한 5건)"
"${PSQL[@]}" -c "GRANT EXECUTE ON FUNCTION lookup_my_applications(text,text,text) TO service_role" -o /dev/null
before_apply=$(concurrent_apply 20 010-1111-0001)
before_lookup=$(concurrent_lookup 20 010-2222-0001)
echo "  신청 20건 동시 → 성공 $before_apply 건 / 조회 20건 동시 → 성공 $before_lookup 건 (5를 넘으면 경쟁 조건 재현)"

echo "[적용 전] 비로그인(anon)이 공개 뷰(public_courses)로 과정을 고칠 수 있는지"
view_write=$("${PSQL[@]}" -At -c "BEGIN" -c "SET LOCAL ROLE anon" -c "WITH x AS (UPDATE public_courses SET place = place RETURNING 1) SELECT count(*) FROM x" -c "ROLLBACK" 2>&1 | tail -1)
echo "  결과: $view_write (숫자가 나오면 수정 가능 = 문제 재현, 되돌림 처리함)"

check_report() { "${PSQL[@]}" -At -F ' | ' -f <(sed -n '1,/^ORDER BY 1, 2;/p' sql/check_security.sql) > "$TMP/check.txt"; }
echo "[적용 전] check_security.sql 판정 (옛 규칙·권한 문제가 드러나야 함)"
check_report
grep '확인 필요' "$TMP/check.txt" | sed 's/^/  /' || true
before_issues=$(grep -c '확인 필요' "$TMP/check.txt" || true)
[ "$before_issues" -gt 0 ] && pass "적용 전 문제 $before_issues 건 발견" || bad "적용 전인데 문제가 발견되지 않음"

# 2) 이번 보강 적용 (두 번 실행해서 재실행 안전성도 확인)
run_sql sql/12_security_hardening.sql
run_sql sql/12_security_hardening.sql
run_sql sql/13_lookup_server_only.sql
run_sql sql/14_staff_role_access_log.sql
run_sql sql/14_staff_role_access_log.sql
run_sql sql/15_daily_visits.sql
run_sql sql/15_daily_visits.sql
run_sql sql/16_member_fee.sql
run_sql sql/16_member_fee.sql
run_sql sql/17_pay_notice.sql
run_sql sql/17_pay_notice.sql
run_sql sql/18_paid_check.sql
run_sql sql/18_paid_check.sql
run_sql sql/19_visit_sources.sql
run_sql sql/19_visit_sources.sql
run_sql sql/20_cancel_notice.sql
run_sql sql/20_cancel_notice.sql
run_sql sql/21_supplies_class_notice.sql
run_sql sql/21_supplies_class_notice.sql
run_sql sql/22_survey_notice.sql
run_sql sql/22_survey_notice.sql
run_sql sql/23_attendance.sql
run_sql sql/23_attendance.sql
run_sql sql/24_audited_admin_read.sql
run_sql sql/24_audited_admin_read.sql
run_sql sql/25_restrict_direct_read.sql
run_sql sql/25_restrict_direct_read.sql
run_sql sql/26_daily_health_check.sql
run_sql sql/26_daily_health_check.sql

echo "[적용 후] check_security.sql 판정 (종료일 미입력만 남아야 함)"
check_report
grep '확인 필요' "$TMP/check.txt" | sed 's/^/  /' || true
leftover=$(grep '확인 필요' "$TMP/check.txt" | grep -vc '종료일 미입력' || true)
[ "$leftover" = "0" ] && pass "규칙·권한·함수·과정삭제 항목 모두 정상" || bad "확인 필요 항목 $leftover 건"

echo "[적용 후] 동시 요청 제한"
after_apply=$(concurrent_apply 20 010-1111-0002)
after_lookup=$(concurrent_lookup 20 010-2222-0002)
[ "$after_apply" = "5" ] && pass "신청 20건 동시 → 정확히 5건 성공" || bad "신청 20건 동시 → $after_apply 건 성공"
[ "$after_lookup" = "5" ] && pass "조회 20건 동시 → 정확히 5건 성공" || bad "조회 20건 동시 → $after_lookup 건 성공"

echo "[적용 후] 접근 규칙·권한·파기"
if PGOPTIONS="-c client_min_messages=notice" "${PSQL[@]}" -f tests/db/checks.sql > "$TMP/checks.log" 2>&1; then
  grep -o 'NOTICE:  .*' "$TMP/checks.log" | sed 's/NOTICE:  /  통과: /'
else
  bad "checks.sql"; cat "$TMP/checks.log"
fi

echo "[옛 SQL 재실행 방지] 실행 금지 줄이 있는 그대로 다시 실행해도 권한이 열리지 않는지"
guard_ok=1
for f in sql/0*.sql sql/10_*.sql sql/11_*.sql; do
  if ! grep -q ARCHIVE_GUARD "$f"; then bad "$f 에 실행 금지 줄 없음"; guard_ok=0; continue; fi
  # SQL Editor처럼 파일 전체를 한 번에 보낸다(-c). 첫 줄에서 오류로 멈춰야 한다.
  if "${PSQL[@]}" -o /dev/null -c "$(sed '/CREATE EXTENSION IF NOT EXISTS pg_cron/d' "$f")" 2>/dev/null; then bad "$f 가 멈추지 않고 실행됨"; guard_ok=0; fi
done
check_report
after_guard=$(grep '확인 필요' "$TMP/check.txt" | grep -vc '종료일 미입력' || true)
[ "$guard_ok" = "1" ] && [ "$after_guard" = "0" ] && pass "옛 SQL 11개 모두 첫 줄에서 멈춤, 실행 후에도 check_security 정상" || bad "옛 SQL 재실행 후 확인 필요 $after_guard 건"

echo "[매일 자동 점검] daily_health_check(sql/26)가 정상일 때 조용하고, 이상은 잡는지"
# 서버 키(service_role)로 부른 결과에서 이상 항목 설명만 한 줄씩 뽑는다
hc() { "${PSQL[@]}" -At -c "SET ROLE service_role" -c "SELECT p ->> 'detail' FROM jsonb_array_elements(public.daily_health_check(false) -> 'problems') p"; }
# 자동 작업이 방금 성공한 것으로 기록(운영 DB처럼)
"${PSQL[@]}" -o /dev/null -c "INSERT INTO cron.job_run_details (jobid, status, return_message, start_time) SELECT jobid, 'succeeded', '1 row', now() - interval '1 hour' FROM cron.job"
# 앞선 시험이 남긴 접속 기록(등급 없는 시험용 줄 포함)은 지우고 시작한다(임시 DB)
"${PSQL[@]}" -o /dev/null -c "DELETE FROM public.admin_access_log"
base=$(hc)
echo "$base" | sed '/^$/d;s/^/  지금 상태: /'
if [ -z "$(echo "$base" | grep -v '종료일 없는 과정' | sed '/^$/d')" ]; then pass "정상 상태에서는 종료일 미입력 외에 이상 없음"; else bad "정상 상태인데 이상 항목이 나옴"; fi
for r in anon authenticated; do
  out=$("${PSQL[@]}" -At -c "SET ROLE $r" -c "SELECT public.daily_health_check(false)" 2>&1 || true)
  echo "$out" | grep -q 'permission denied' && pass "$r 은(는) 점검 함수를 실행할 수 없음" || bad "$r 이(가) 점검 함수를 실행함: $out"
done
first=$("${PSQL[@]}" -At -c "SET ROLE service_role" -c "SELECT public.daily_health_check() ->> 'first_run_today'" -c "SELECT public.daily_health_check() ->> 'first_run_today'" | tr '\n' ' ')
[ "$first" = "true false " ] && pass "같은 날 두 번째 실행은 first_run_today=false(문자 하루 한 번)" || bad "first_run_today: $first"
# 이상 상황을 하나씩 만들고(되돌림 처리) 잡히는지 본다
expect() { local label=$1 setup=$2 pattern=$3 out
  out=$("${PSQL[@]}" -At -c "BEGIN" -c "$setup" -c "SET LOCAL ROLE service_role" \
        -c "SELECT p ->> 'detail' FROM jsonb_array_elements(public.daily_health_check(false) -> 'problems') p" -c "ROLLBACK" 2>&1)
  echo "$out" | grep -q -- "$pattern" && pass "$label" || { bad "$label"; echo "$out" | sed 's/^/    /'; }
}
expect "신청 대량 삭제(24시간 12건)를 잡음" "INSERT INTO public.admin_access_log (user_role, action, detail) VALUES ('admin', 'delete_applications', '요청 12건, 삭제 12건')" '신청 삭제 12건'
expect "엑셀 대량 다운로드(24시간 10회)를 잡음" "INSERT INTO public.admin_access_log (user_role, action, detail) SELECT 'staff', 'download_csv', '조회 3건' FROM generate_series(1, 10)" '엑셀 다운로드 10회'
expect "새로 생긴 로그인 계정을 잡음" "INSERT INTO auth.users (email, raw_app_meta_data, created_at) VALUES ('new@staff.dcciedu.co.kr', '{\"role\":\"staff\"}', now())" '새 로그인 계정 1개'
expect "OTP 없는 슈퍼관리자를 잡음" "DELETE FROM auth.mfa_factors" 'OTP 없는 슈퍼관리자 1명'
expect "자동 파기 실패를 잡음" "INSERT INTO cron.job_run_details SELECT jobid, 'failed', 'error', now() FROM cron.job WHERE jobname = 'purge-old-applications'" '개인정보 자동 파기(매월): 마지막 실행 failed'
expect "자동 정리가 오래 안 돈 것을 잡음" "DELETE FROM cron.job_run_details WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'purge-lookup-log')" '제때 성공한 기록 없음'
expect "RLS가 꺼진 표를 잡음" "ALTER TABLE public.lookup_log DISABLE ROW LEVEL SECURITY" 'RLS 꺼진 표 1개'
expect "접속 기록 표가 홈페이지 키에 열린 것을 잡음" "GRANT SELECT ON public.admin_access_log TO anon" '열리면 안 되는 표 권한'
expect "개인정보 칸 직접 읽기 권한이 다시 열린 것을 잡음" "GRANT SELECT ON public.education_apply TO authenticated" '직접 읽히는 개인정보 칸 7개'
expect "가짜 신청 급증(24시간 50건)을 잡음" "INSERT INTO public.education_apply (course_id, req_id, company, biz_no, name, phone, email, agree_privacy) SELECT '11111111-1111-1111-1111-111111111111', 'hc-' || g, '회사', '123-45-67890', '이름', '010-0000-0000', 'x@example.com', true FROM generate_series(1, 50) g" '24시간 신청 [0-9]\+건'
leak=$("${PSQL[@]}" -At -c "SET ROLE service_role" -c "SELECT public.daily_health_check(false)::text")
echo "$leak" | grep -Eq '@|010-|홍길동' && bad "점검 결과에 개인정보가 들어 있음" || pass "점검 결과에 이메일·전화번호·이름 없음"

echo "[계정 점검] 등급 없는 계정(외부 가입)·OTP 없는 슈퍼관리자를 check_security가 잡는지"
"${PSQL[@]}" -o /dev/null -c "INSERT INTO auth.users (email) VALUES ('stranger@example.com'); INSERT INTO auth.users (email, raw_app_meta_data) VALUES ('nootp@example.com', '{\"role\":\"admin\"}')"
check_report
grep -q '9.계정 | (등급 없음) | 1개 | 확인 필요' "$TMP/check.txt" && grep -q '10.OTP | admin | 2명 중 OTP 등록 1명 | 확인 필요' "$TMP/check.txt" \
  && pass "등급 없는 계정 1개, OTP 없는 슈퍼관리자 1명을 '확인 필요'로 표시" || { bad "계정 점검"; grep -E '^(9|10)\.' "$TMP/check.txt"; }

[ "$fail" = "0" ] && echo "결과: 모두 통과" || { echo "결과: 실패 있음"; exit 1; }
