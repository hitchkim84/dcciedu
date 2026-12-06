-- 26. 매일 자동 점검 (이상 있으면 담당자 휴대폰으로 문자)
-- Netlify 예약 함수(netlify/functions/daily-check.js)가 매일 아침 9시에 서버 키로 이 함수를 한 번 부른다.
-- 함수는 '이상 있는 항목'만 돌려준다(이상 없으면 빈 목록). 개인정보(이름·연락처 등)는 돌려주지 않고 항목 이름·건수만 돌려준다.
-- 점검 항목
--   1) 보안 규칙: check_security.sql의 핵심 항목(RLS·표 권한·함수 권한·개인정보 칸·과정 삭제 방식)
--   2) 계정: 등급 없는 계정, OTP 없는 슈퍼관리자, 슈퍼관리자 1명 아님, 하루 사이 새로 생긴 계정
--   3) 자동 작업: 개인정보 파기·기록 정리(pg_cron)가 실패했거나 제때 성공 기록이 없음
--   4) 최근 24시간 이상 행동: 신청 삭제 10건 이상, 엑셀 다운로드 10회 이상, 등급 없는 기록, 신청 50건 이상
--   5) 종료일 없는 과정(개인정보 자동 파기에서 빠짐)
-- 같은 날 두 번 이상 불려도 문자는 하루 한 번만 나가게 health_check_runs에 실행 날짜를 남긴다(first_run_today).
-- SQL Editor에서 결과만 보려면 daily_health_check(false)로 부른다(실행 기록을 남기지 않음).
-- check_security.sql을 바꾸면 이 함수의 1)도 같이 맞춘다.
-- 여러 번 실행해도 안전하다. 되돌리기: DROP FUNCTION public.daily_health_check(boolean); DROP TABLE public.health_check_runs;

BEGIN;

CREATE TABLE IF NOT EXISTS public.health_check_runs (
  day date PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  problems integer NOT NULL DEFAULT 0
);
ALTER TABLE public.health_check_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.health_check_runs FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.daily_health_check(p_record boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_problems jsonb := '[]'::jsonb;
  v_n bigint;
  v_m bigint;
  v_today date := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_first boolean;
  v_job record;
  v_last_ok timestamptz;
  v_last_status text;
BEGIN
  -- 1) 보안 규칙 -------------------------------------------------------------
  -- 관리자 규칙에 admin·aal2(OTP) 조건이 없는 것 (과정 공개 읽기는 예외)
  SELECT count(*) INTO v_n FROM pg_catalog.pg_policies p
   WHERE p.schemaname = 'public'
     AND NOT (p.tablename = 'courses' AND p.cmd = 'SELECT')
     AND NOT (coalesce(p.qual, '') || coalesce(p.with_check, '') LIKE '%admin%'
              AND coalesce(p.qual, '') || coalesce(p.with_check, '') LIKE '%aal2%');
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', 'OTP 조건 없는 접근 규칙 ' || v_n || '개'); END IF;

  -- 있어야 할 규칙이 빠짐
  SELECT count(*) INTO v_n FROM (VALUES
      ('courses', 'Admin can insert courses'), ('courses', 'Admin can update courses'), ('courses', 'Admin can delete courses'),
      ('education_apply', 'Admin or staff can view applications'), ('education_apply', 'Admin can update applications'),
      ('education_apply', 'Admin can delete applications')) e(t, n)
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies p WHERE p.schemaname = 'public' AND p.tablename = e.t AND p.policyname = e.n);
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', '빠진 접근 규칙 ' || v_n || '개'); END IF;

  -- RLS 꺼진 표
  SELECT count(*) INTO v_n FROM pg_catalog.pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity;
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', 'RLS 꺼진 표 ' || v_n || '개'); END IF;

  -- 홈페이지 키(anon)·로그인 사용자(authenticated)가 열면 안 되는 표·뷰 권한
  SELECT count(*) INTO v_n FROM pg_catalog.pg_class c CROSS JOIN (VALUES ('anon'), ('authenticated')) r(rol)
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p')
     AND (
       (c.relname = 'education_apply' AND r.rol = 'anon' AND has_table_privilege(r.rol, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
       OR (c.relname IN ('lookup_log', 'apply_list_by_course', 'admin_access_log', 'daily_visits', 'daily_visit_sources', 'health_check_runs')
           AND has_table_privilege(r.rol, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
       OR (c.relkind IN ('v', 'm') AND has_table_privilege(r.rol, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE'))
       OR (c.relkind IN ('r', 'p') AND has_table_privilege(r.rol, c.oid, 'TRUNCATE'))
     );
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', '열리면 안 되는 표 권한 ' || v_n || '개'); END IF;

  -- SECURITY DEFINER 함수: search_path 미고정, 홈페이지 키로 실행 가능(관리자 명단 조회 함수는 로그인 사용자만 허용)
  SELECT count(*) INTO v_n FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
     AND (
       coalesce(array_to_string(p.proconfig, ','), '') NOT LIKE '%search_path=""%'
       OR has_function_privilege('anon', p.oid, 'EXECUTE')
       OR (has_function_privilege('authenticated', p.oid, 'EXECUTE')
           AND p.oid IS DISTINCT FROM to_regprocedure('public.admin_read_applications(text,uuid,uuid[])'))
     );
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', '권한이 열린 DB 함수 ' || v_n || '개'); END IF;

  -- 관리자 로그인 토큰으로 개인정보 칸을 직접 읽기·고치기 (sql/25)
  SELECT count(*) INTO v_n FROM unnest(ARRAY['name', 'phone', 'email', 'company', 'biz_no', 'dept', 'position']) AS c(col)
   WHERE has_column_privilege('authenticated', 'public.education_apply', c.col, 'SELECT')
      OR has_column_privilege('authenticated', 'public.education_apply', c.col, 'UPDATE');
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', '기록 없이 직접 읽히는 개인정보 칸 ' || v_n || '개(sql/25 재실행)'); END IF;

  -- 과정 삭제 시 신청자 함께 삭제되는 설정
  SELECT count(*) INTO v_n FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.education_apply'::regclass AND contype = 'f' AND confdeltype NOT IN ('r', 'a');
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '보안 규칙', 'detail', '과정 삭제 시 신청자도 삭제되는 설정'); END IF;

  -- 2) 계정 -------------------------------------------------------------------
  SELECT count(*) INTO v_n FROM auth.users u WHERE coalesce(u.raw_app_meta_data ->> 'role', '') NOT IN ('admin', 'staff');
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '계정', 'detail', '등급 없는 로그인 계정 ' || v_n || '개(모르는 계정이면 바로 삭제)'); END IF;

  SELECT count(*), count(*) FILTER (WHERE EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = u.id AND f.status = 'verified'))
    INTO v_n, v_m FROM auth.users u WHERE u.raw_app_meta_data ->> 'role' = 'admin';
  IF v_n <> 1 THEN v_problems := v_problems || jsonb_build_object('item', '계정', 'detail', '슈퍼관리자 ' || v_n || '명(1명이어야 함)'); END IF;
  IF v_m < v_n THEN v_problems := v_problems || jsonb_build_object('item', '계정', 'detail', 'OTP 없는 슈퍼관리자 ' || (v_n - v_m) || '명'); END IF;

  SELECT count(*) INTO v_n FROM auth.users u WHERE u.created_at > now() - interval '24 hours';
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '계정', 'detail', '24시간 안에 새 로그인 계정 ' || v_n || '개(직접 만든 것이면 정상)'); END IF;

  -- 3) 자동 작업(pg_cron) -----------------------------------------------------
  BEGIN
    FOR v_job IN SELECT * FROM (VALUES
        ('purge-lookup-log', interval '2 days', '신청 확인 조회 기록 정리(매일)'),
        ('purge-old-applications', interval '32 days', '개인정보 자동 파기(매월)'),
        ('purge-admin-access-log', interval '32 days', '관리자 접속 기록 정리(매월)')) AS j(name, max_gap, label)
    LOOP
      IF NOT EXISTS (SELECT 1 FROM cron.job c WHERE c.jobname = v_job.name AND c.active) THEN
        v_problems := v_problems || jsonb_build_object('item', '자동 작업', 'detail', v_job.label || ': 등록 안 됨 또는 꺼짐');
        CONTINUE;
      END IF;
      SELECT max(d.start_time) FILTER (WHERE d.status = 'succeeded'),
             (array_agg(d.status ORDER BY d.start_time DESC))[1]
        INTO v_last_ok, v_last_status
        FROM cron.job_run_details d JOIN cron.job c ON c.jobid = d.jobid
       WHERE c.jobname = v_job.name;
      IF v_last_status IS NOT NULL AND v_last_status NOT IN ('succeeded', 'running', 'starting') THEN
        v_problems := v_problems || jsonb_build_object('item', '자동 작업', 'detail', v_job.label || ': 마지막 실행 ' || v_last_status);
      ELSIF v_last_ok IS NULL OR v_last_ok < now() - v_job.max_gap THEN
        v_problems := v_problems || jsonb_build_object('item', '자동 작업', 'detail', v_job.label || ': 제때 성공한 기록 없음');
      END IF;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    v_problems := v_problems || jsonb_build_object('item', '자동 작업', 'detail', '실행 기록을 읽지 못함(' || SQLSTATE || ')');
  END;

  -- 4) 최근 24시간 이상 행동 ----------------------------------------------------
  SELECT count(*) FILTER (WHERE action = 'delete_application')
         + coalesce(sum((substring(detail FROM '삭제 ([0-9]+)건'))::bigint) FILTER (WHERE action = 'delete_applications'), 0),
         count(*) FILTER (WHERE action = 'download_csv')
    INTO v_n, v_m
    FROM public.admin_access_log WHERE created_at > now() - interval '24 hours';
  IF v_n >= 10 THEN v_problems := v_problems || jsonb_build_object('item', '이상 행동', 'detail', '24시간 신청 삭제 ' || v_n || '건'); END IF;
  IF v_m >= 10 THEN v_problems := v_problems || jsonb_build_object('item', '이상 행동', 'detail', '24시간 엑셀 다운로드 ' || v_m || '회'); END IF;

  SELECT count(*) INTO v_n FROM public.admin_access_log
   WHERE created_at > now() - interval '24 hours' AND coalesce(user_role, '') NOT IN ('admin', 'staff');
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '이상 행동', 'detail', '등급 없는 접속 기록 ' || v_n || '건'); END IF;

  SELECT count(*) INTO v_n FROM public.education_apply WHERE created_at > now() - interval '24 hours';
  IF v_n >= 50 THEN v_problems := v_problems || jsonb_build_object('item', '이상 행동', 'detail', '24시간 신청 ' || v_n || '건(가짜 신청 의심)'); END IF;

  -- 5) 종료일 없는 과정 ---------------------------------------------------------
  SELECT count(*) INTO v_n FROM public.courses c WHERE c.end_date IS NULL;
  IF v_n > 0 THEN v_problems := v_problems || jsonb_build_object('item', '과정', 'detail', '종료일 없는 과정 ' || v_n || '개(개인정보 자동 파기 안 됨)'); END IF;

  -- 실행 기록(하루 한 번만 문자 보내기용). p_record=false(미리 보기)면 남기지 않는다.
  v_first := false;
  IF coalesce(p_record, true) THEN
    INSERT INTO public.health_check_runs (day, problems) VALUES (v_today, jsonb_array_length(v_problems))
    ON CONFLICT (day) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_first := v_n = 1;
  END IF;

  RETURN jsonb_build_object('day', v_today, 'first_run_today', v_first, 'problems', v_problems);
END;
$$;

REVOKE ALL ON FUNCTION public.daily_health_check(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.daily_health_check(boolean) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- 확인 1: definer=true, 실행 가능 = service_role만
SELECT p.prosecdef AS definer, p.proconfig AS config,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
       has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role
  FROM pg_proc p WHERE p.oid = 'public.daily_health_check(boolean)'::regprocedure;
-- 확인 2: 지금 점검 결과 미리 보기(이상 있는 항목만, 빈 목록 [] 이면 이상 없음). 실행 기록은 남기지 않는다.
SELECT public.daily_health_check(false) -> 'problems' AS 이상항목;
