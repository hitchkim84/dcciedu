# DCCI_EDU 작업 기준

대구상공회의소 교육센터 홈페이지(dcciedu.co.kr). 모든 작업은 아래 우선순위로 판단한다.
기준끼리 충돌하면 번호가 앞선 것을 따른다.

## 1. 보안 (개인정보 탈취, 해커 침입 방지)
- 신청자 개인정보(이름, 연락처, 이메일, 사업자번호 등)는 관리자만 조회할 수 있어야 한다. Supabase RLS로 막고, 서버 함수에서도 한 번 더 확인한다.
- 관리자 등급(`app_metadata.role`): `admin` = 슈퍼관리자(모든 기능, OTP 필수), `staff` = 일반관리자(명단 보기·엑셀 다운로드만, OTP 없음 — 2026-10 결정: 직원 수가 적고 조회만 가능). 등급은 화면(`admin.js`)·서버(`proxy.js`)·DB(`sql/14`) 세 곳에서 확인한다.
- 관리자 접속 기록: 명단 조회·엑셀 다운로드·삭제·과정 변경을 `admin_access_log`에 남긴다(관리자 키로는 읽기·쓰기 불가, 2년 보관 후 자동 삭제, `sql/14`).
- 신청자 개인정보 읽기는 DB 함수 `admin_read_applications`(`sql/24`)로만 한다: 함수 안에서 등급·OTP 확인 → 조회 → 접속 기록을 한 번에 처리해 **기록에 실패하면 명단·엑셀·알림톡 대상 모두 나가지 않는다**. 관리자 로그인 토큰으로는 개인정보 칸(성명·연락처·이메일·회사·사업자번호·부서·직위)을 DB에서 직접 읽거나 고칠 수 없다(`sql/25`, 직접 고칠 수 있는 칸은 회원 구분·교육비·입금확인·출석뿐). 엑셀(CSV)은 서버가 만들고 수식 실행을 막는다(`proxy.js` `csvCell`). `sql/12`를 다시 실행하면 `sql/25`도 다시 실행한다.
- 키·비밀번호·실제 관리자 이메일은 코드나 GitHub에 올리지 않는다. 저장소는 public이다. 비밀값은 Netlify 환경변수에만 둔다.
- 관리자 페이지는 아이디·비밀번호로 로그인한다(구글 로그인은 2026-10 시도 후 제거). 슈퍼관리자는 이메일 + 2단계 인증(Supabase TOTP OTP), 일반관리자는 아이디(`아이디@staff.dcciedu.co.kr` 계정)만. 슈퍼관리자 비밀번호는 다른 곳에서 쓰지 않는 16자 이상, 일반관리자는 12자 이상으로 한다.
- 과정 등록·수정·삭제와 신청 삭제(개별·일괄)는 슈퍼관리자 + OTP 통과(aal2)만, 명단 조회는 슈퍼관리자(aal2) 또는 일반관리자. 화면·서버(`proxy.js`)·DB(RLS, `sql/12`·`sql/14`) 세 곳에서 모두 확인한다. 운영 DB 상태는 `sql/check_security.sql`(읽기 전용)로 점검한다.
- 공개 뷰(`public_courses`)는 읽기만 허용한다. 뷰는 소유자 권한으로 동작해 RLS를 거치지 않으므로 새 뷰를 만들면 쓰기 권한을 회수한다.
- SECURITY DEFINER 함수는 `SET search_path = ''`로 만들고 표는 `public.`을 붙여 쓴다. 실행 권한은 필요한 역할(service_role)에만 준다.
- `SUPABASE_SERVICE_ROLE_KEY`는 서버 함수(`netlify/functions/`)에서만 쓰고, 브라우저로 내려보내지 않는다. 공개 키 자리(`SUPABASE_KEY`)에 서비스 키를 잘못 넣으면 서버·`config.js`가 그 값을 쓰지도 내보내지도 않는다(설정 오류로 멈춤).
- 사용자 입력은 서버에서 검증하고, 화면에 출력할 때는 이스케이프한다(XSS 방지).
- 변경 후에는 개인정보가 새로 노출되는 경로가 생기지 않았는지 확인한다.
- 신청 정보는 Supabase DB에만 저장한다. 구글 시트 등 외부로 복사하지 않는다(2026-10 연동 제거). 예외: 신청 접수 안내 알림톡(솔라피)에는 성명·휴대폰·과정명·교육일시·장소만, 교육비 입금 안내 알림톡(관리자 '입금안내' 버튼, 슈퍼관리자만, `sql/17`)에는 성명·휴대폰·과정명·교육일시·교육비·회원사/비회원사 구분·입금계좌·입금기한만, 교육 폐강 안내 알림톡(관리자 '폐강안내' 버튼, 슈퍼관리자만, 과정 신청자 전원, `sql/20`)에는 성명·휴대폰·과정명·교육일시만, 교육 안내 알림톡(관리자 '교육안내' 버튼, 교육 전날, 슈퍼관리자만, 폐강 안내 받은 신청 제외, `sql/21`)에는 성명·휴대폰·과정명·교육일시·장소만, 교육 만족도 조사 안내 알림톡(관리자 '선택 만족도조사' 버튼, 교육 끝날 무렵 체크한 참석자에게만, 슈퍼관리자만, 폐강 안내 받은 신청 제외, `sql/22`)에는 성명·휴대폰·과정명만 보낸다(회사명·사업자번호·이메일은 보내지 않음). 설문(탈리)은 익명으로 받고 링크는 템플릿 버튼에 고정해 신청자 정보를 설문 사이트로 보내지 않는다. 개인정보처리방침 제4조 위탁 표에 적혀 있어야 한다.
- 알림톡 키(`SOLAPI_*`)는 Netlify에서 Secret·Production 전용으로 둔다. 입금계좌는 코드에 넣지 않고 Netlify 환경변수 `PAYMENT_ACCOUNT`에 둔다. 발송 실패는 신청 결과에 영향을 주지 않는다.
- 입력값 검증은 서버(`proxy.js`)와 DB 함수(`atomic_course_apply`) 양쪽에 같은 기준으로 둔다.
- 가짜 신청 방지: 허니팟 칸 + Cloudflare Turnstile(`TURNSTILE_SITE_KEY`·`TURNSTILE_SECRET`). 키가 없거나 Cloudflare 확인이 안 되면 신청을 거절한다(비상시에만 `TURNSTILE_DISABLED=true`). 토큰의 호스트(dcciedu.co.kr)와 action(`apply`)도 확인한다. Cloudflare에는 확인 토큰·IP만 보내고 신청 내용은 보내지 않는다. 신청·조회 함수는 서버 키로만 호출(`sql/10`, `sql/13`).
- 신청 확인(홈페이지 '신청 확인'): 성명·휴대폰·이메일 3가지가 모두 일치할 때만 과정명·교육일시·신청일시를 보여준다. 본인 인증이 아니므로(세 가지를 아는 사람은 조회 가능) 개인정보는 돌려주지 않고, 틀려도 같은 답을 준다. 반복 조회 제한과 일치 확인은 DB 함수 `lookup_my_applications`(`sql/12`)에서 잠금 후 한다.
- 신청 삭제(관리자 명단의 '삭제'·체크 후 '선택 삭제'): 슈퍼관리자(OTP 통과)만, 화면 확인 창 → 서버(일괄은 최대 100건) → DB 규칙 순서로 확인한다. 삭제는 되돌릴 수 없다.
- 회원사 교육비(`sql/16`): 회비 납부 회원사의 사업자등록번호만 `member_companies`에 둔다(회사명·당연/임의 구분·미납 여부·회비 금액은 저장하지 않음). 명단 보기·바꾸기는 슈퍼관리자(OTP)만(화면·서버·DB). 판별 결과는 신청 전에는 보여주지 않고(회비 납부 여부 노출 방지) 신청 완료 후에만 알린다. 접속 기록에는 사업자번호 끝 4자리만 남긴다. 명단은 반기마다 타부서에서 받아 교체하고, 받은 엑셀·CSV는 올린 뒤 PC에서 지운다.
- 입금 확인(관리자 명단 '입금확인' 칸, `sql/18` `paid_at`): 슈퍼관리자(OTP)만 체크·해제한다(화면·서버·DB 규칙). 체크할 때마다 접속 기록에 남는다. 일반관리자는 보기만.
- 출석(관리자 명단 '출석' 칸, `sql/23` `attended_at`): 슈퍼관리자(OTP)만 체크·해제한다(화면·서버·DB 규칙). 체크할 때마다 접속 기록에 남는다. 만족도 조사는 체크한 사람, 없으면 출석한 사람에게 보낸다.
- 과정 삭제: 신청자가 있는 과정은 삭제할 수 없다(서버 확인 + DB `ON DELETE RESTRICT`, `sql/12`).
- 개인정보 파기: 교육 종료일(`courses.end_date`) + 1년이 지난 신청은 `purge_old_applications()`가 매월 자동 삭제(`sql/12`, pg_cron). 종료일이 없는 과정은 지우지 않으므로 관리자가 종료일을 입력한다. 자동 실행 성공 여부는 `sql/check_cron.sql`(읽기 전용)로 확인한다. 삭제 테스트는 운영 DB가 아닌 임시 DB(`tests/db/run.sh`)에서 한다.
- 외부 스크립트 금지: 디자인은 `public/tailwind.css`(미리 생성)만 쓴다. 관리자 페이지는 CSP로 외부·인라인 스크립트를 모두 막는다(코드는 `public/admin.js`, 버튼은 `data-action`으로 연결, onclick 금지). 홈페이지도 CSP로 허용한 외부 주소(Cloudflare·네이버 지도·글꼴)만 쓴다. 새 외부 주소가 필요하면 `netlify.toml` CSP에 추가.
- 관리자 로그인 정보는 기본으로 브라우저 탭 안(sessionStorage)에만 두고, 30분 동안 조작이 없으면 자동 로그아웃한다. 슈퍼관리자가 OTP 화면에서 "이 PC 기억"을 체크하면 30일 동안 그 브라우저(localStorage)에 두어 OTP를 다시 묻지 않고, 자리 비움 로그아웃은 10시간으로 한다(2026-10 결정: OTP 입력 부담, 2026-11 4시간→10시간: 출근 때 로그인하면 퇴근 때까지 유지). 자리를 비울 때는 윈도우 잠금(Win+L)을 한다. 회사 PC에서만 체크하고, 로그아웃하거나 30일이 지나면 기억을 지우고 서버 세션도 끊는다.
- `SUPABASE_SERVICE_ROLE_KEY`·`TURNSTILE_SECRET`은 Netlify에서 Production 배포에만 쓰이게 한다(Deploy Preview 제외). 공개 저장소라 외부인의 PR 미리보기가 비밀값을 읽을 수 있기 때문.
- API CORS는 `https://dcciedu.co.kr`만 허용한다.
- 매일 자동 점검(`sql/26` `daily_health_check` + `netlify/functions/daily-check.js`, 매일 오전 9시): 보안 규칙·계정(등급 없는 계정·OTP·새 계정)·자동 작업(pg_cron)·24시간 이상 행동(삭제·엑셀 대량, 신청 급증)·종료일 없는 과정을 확인해 이상이 있으면 `ALERT_PHONE`으로 문자(솔라피, 발신번호 `ALERT_SENDER` — `SOLAPI_SENDER`와 따로 둔다: `SOLAPI_SENDER`를 넣으면 신청 알림톡 실패 시 문자 대체 발송이 켜짐)를 보낸다. 문자에는 항목·건수만(개인정보 없음), 하루 한 번만, 매달 1일엔 '이상 없음'. 예약 시각(9:00~9:29)에만 동작하고 `/api/daily-check`는 막는다. SQL Editor 미리 보기: `SELECT public.daily_health_check(false);`
- 개인정보 사고(유출·불법 접근 의심)는 `INCIDENT_RESPONSE.md` 순서대로 한다: 막기(1시간) → 범위 확인 → 회사 보고·신청자 통지·기관 신고(알게 된 때부터 72시간).

## 2. 홈페이지 안정성
- 운영 배포 브랜치는 `netlify-test`다. 여기에 머지하면 바로 실제 사이트에 배포된다.
- 수정은 작업 브랜치에 모아 두고, 사용자가 확인한 뒤 마지막에 한 번만 배포한다(Netlify 크레딧 절약). PR도 그때 만든다.
- 회사 PC에 남아 있는 옛 작업 폴더(2026-10-01 이전 Antigravity 작업본)에서 수정해 올리지 않는다. 오늘 이후 고친 내용을 덮어쓸 수 있다. 직접 수정할 때는 GitHub 최신 상태를 먼저 받는다.
- 배포 전에 `site`에서 `node --test tests/proxy.test.js`를 실행해 통과를 확인한다. SQL을 바꿨으면 `bash tests/db/run.sh`(실제 PostgreSQL 임시 DB)도 통과해야 한다. 가짜 DB 테스트 결과만으로 실제 차단을 주장하지 않는다.
- `netlify.toml`이 `site` 안에 있으므로 Netlify Base directory는 `site`이다. 폴더 이름이나 `netlify.toml`을 바꾸면 Netlify 설정도 함께 바꿔야 한다.
- DB 변경은 `site/sql/`에 번호를 붙인 SQL 파일로 남긴다. 여러 번 실행해도 안전하게 작성하고, Supabase SQL Editor에서 직접 실행한다. 옛 SQL(01~11)은 첫 줄에 실행 금지 줄(`ARCHIVE_GUARD`)이 있어 실수로 실행해도 멈춘다(2026-10-02 권한 재개방 재발 방지). 지우지 않는다.
- 서버 로그에는 DB 오류의 종류·메시지만 남긴다(`errInfo`). 오류 객체 전체(details에 신청자 행이 들어 있을 수 있음)를 로그에 찍지 않는다.

## 3. 쉬운 수정
- 구조는 단순하게 유지한다. 정적 HTML(`public/`), 서버 함수(`netlify/functions/`), SQL(`sql/`).
- 새 라이브러리나 빌드 단계를 늘리지 않는다.
- 주석과 문서는 한국어로, 파일 인코딩은 UTF-8로 쓴다.

## 직원 계정(일반관리자) 관리
- 직원마다 개인 계정(공용 계정·공용 비밀번호 금지). Supabase 회원가입은 막고 슈퍼관리자가 만든다.
- 만들기: Supabase → Authentication → Users → Add user(이메일 `아이디@staff.dcciedu.co.kr`, Auto Confirm) → SQL Editor에서 `UPDATE auth.users SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"staff"}'::jsonb WHERE email = '아이디@staff.dcciedu.co.kr';` (실행 후 쿼리 삭제)
- 퇴사·이동 시 바로 Delete user. 접속 기록은 SQL Editor에서 `SELECT * FROM admin_access_log ORDER BY created_at DESC LIMIT 100;`로 월 1회 확인한다.
- 홈페이지 접속 횟수(날짜별 숫자만, `sql/15`): SQL Editor에서 `SELECT to_char(day, 'YYYY-MM') AS 월, sum(visits) AS 접속 FROM daily_visits GROUP BY 1 ORDER BY 1 DESC;`
- 유입 경로(경로 이름·날짜별 숫자만, `sql/19`): 홍보 링크에 `?from=이름`(영문 소문자·숫자·-·_ 20자 이내, 예: news·mail·kakao·sms·qr)을 붙이면 그 이름으로, 없으면 naver·google·daum·kakaotalk·dcci·korcham·etc·direct로 센다. 검색어·전체 주소·IP는 저장하지 않는다. 조회: `SELECT source AS 경로, sum(visits) AS 접속 FROM daily_visit_sources WHERE day >= (now() AT TIME ZONE 'Asia/Seoul')::date - 6 GROUP BY 1 ORDER BY 2 DESC;`
- 네이버 검색 노출·검색어 통계: 네이버 서치어드바이저(회사 네이버 계정, 2026-11 등록). 소유 확인 태그는 `index.html`의 `naver-site-verification`(공개 값, 지우지 않음). 사이트맵 `https://dcciedu.co.kr/sitemap.xml`.

## 계정·소유 구조와 업무 인계 (비밀번호 등 실제 값은 적지 않는다)
| 구성 | 소유 | 로그인 |
|---|---|---|
| 코드 (GitHub `hitchkim84/dcciedu`) | 개인 | 개인 GitHub |
| 배포 (Netlify `dcciedu.co.kr`) | 회사 | 웹 운영 전용 구글 계정 메일 + 비밀번호 + Netlify OTP (구글 버튼 로그인 안 씀: 누르면 빈 새 계정이 생김) |
| DB (Supabase 조직 `DCCI`, 프로젝트 `DCCI_EDU`) | 개인 + 회사 공동 Owner | 개인: 개인 GitHub / 회사: 웹 운영 전용 구글 계정 메일 + 비밀번호 + OTP (회사 GitHub 멤버는 2026-11 제거) |
| 관리자 페이지 | 회사 | 슈퍼관리자: 웹 운영 전용 구글 계정 메일 + 비밀번호(16자 이상) + OTP (2026-11 회사 이메일에서 변경) |
| 알림톡 발송 (솔라피) | 회사 (사업자 인증) | 웹 운영 전용 계정 아이디 + 비밀번호(솔라피는 6~16자 제한) + Google OTP, 담당자 휴대폰 본인인증. 소셜(구글) 로그인 연동은 2026-11 해제 |
| 도메인 (`dcciedu.co.kr`, 가비아) | 회사 | 가비아 아이디 + 비밀번호 + OTP, 해외 로그인 차단, 알림 메일은 웹 운영 전용 계정. 구글 연동은 2026-11 해제(구글 로그인은 OTP를 건너뛰었음). **만료 2027-09-30, 자동 연장 아님 → 9월 초에 연장(연 22,000원)**. 만료되면 홈페이지가 안 열린다 |

- 모든 계정은 2단계 인증을 켠다. 홈페이지 운영(Netlify·Supabase·솔라피·GitHub)은 **웹 운영 전용 구글 계정** 크롬 프로필에서만 한다. 팀 공용 구글 계정은 팀원이 함께 쓰므로(2026-11 결정) 그 프로필에 운영 비밀번호를 저장하지 않는다.
- 백업 코드·복구 코드(구글·Netlify·Supabase)는 출력해 회사 보관 장소에 두고 PC 파일은 지운다. 주소·비밀번호는 이 문서에 적지 않는다.

인계할 때 순서
1. 관리자 페이지 OTP: 기존 인증 수단을 지우고 새 담당자 휴대폰으로 다시 등록. Supabase SQL Editor에서 `DELETE FROM auth.mfa_factors WHERE user_id = (SELECT id FROM auth.users WHERE raw_app_meta_data ->> 'role' = 'admin');` 실행 후 관리자 페이지에 다시 로그인하면 QR 등록 화면이 나온다. (휴대폰 분실 때도 같은 방법)
2. 웹 운영 전용 구글 계정: 비밀번호 변경 → 2단계 인증(OTP) 기기를 새 담당자 휴대폰으로 변경 → 백업 코드 재발급 후 회사가 관리하는 곳에 보관 → 옛 기기 로그아웃. Netlify·Supabase 비밀번호와 OTP도 같은 방식으로 새 담당자에게 옮긴다.
3. 회사 GitHub 계정: 비밀번호 변경 → 2단계 인증 기기 변경 → 복구 코드 재발급.
4. 관리자 페이지 비밀번호 변경 (Supabase SQL Editor, 실행 후 쿼리 삭제). SQL에 넣을 값(이메일·비밀번호)은 실행 전에 직접 바꿔 넣고, 실행 후 `auth.users`에서 이메일이 바뀌었는지 확인한다.
5. Supabase 조직 `DCCI`(프로젝트 `DCCI_EDU`): 새 담당자 확인 후 개인 계정 Owner 제외.
6. 코드: 회사 쪽 GitHub에 사본을 만들고 Netlify 연결을 그쪽으로 바꾼다(개인 저장소는 넘기지 않음).
7. 도메인(dcciedu.co.kr)과 Netlify 결제 수단이 회사 명의인지 확인.
8. 솔라피: 계정 담당자 본인인증(휴대폰)을 새 담당자로 변경. 잔액·자동충전(OFF 유지) 확인.
