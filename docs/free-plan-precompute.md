# 무거운 응답 미리 계산 (Free CPU 대응 안 A) — 설계

상태: 설계 확인 대기 · 작성 2026-11-27 · 상위 문서 `docs/free-plan-cpu.md`

## 배경

- 무료 요금제의 CPU 한도는 요청 1건당 10ms다. 넘으면 요금은 없지만 요청이 끊길 수 있다.
- 운영 측정값

| 요청 | CPU |
|---|---|
| 일간보 | 32ms |
| `/모으기` | 40ms |
| `/policy` | 12ms |
| `/help` | 9ms |

- 정밀 측정(`docs/free-plan-cpu.md` 2단계-가)
  - 무거운 응답은 계획 86개분의 계산과 첫 실행 비용이 겹친다. 부분 수정만으로는 10ms 미만이 어렵다.
  - `localeCompare` 첫 호출 하나가 5~9ms다.

## 목표

- 무거운 응답은 GitHub Actions에서 미리 계산해 D1에 저장한다. Actions에는 CPU 한도가 없다.
- Worker는 저장된 결과를 읽어 보내기만 한다.
- 대상
  - 명령: `/모으기`, `/weekly`, `/추천`
  - 정기 보고서: 일간보, 주간보
  - 정기 실행의 신호 갱신(5년 주간 차트 해석)도 Actions로 옮긴다.
- 응답 내용은 지금 직접 계산한 결과와 글자 하나까지 같아야 한다. 차이는 첫 줄의 기준 시각 표시뿐이다.
- 운영에서 저장 결과를 쓴 요청의 CPU가 10ms 미만이어야 한다.

## 사용자 결정 (2026-11-27)

- 미리 계산은 1시간마다 한다. 답장에 기준 시각을 표시한다.
- 계획을 바꾸면 자동으로 다시 계산한다. Worker가 Actions 실행을 요청한다.
- 미리 만든 결과가 없거나 쓸 수 없으면 지금처럼 Worker가 직접 계산한다.

## 구조

```
GitHub Actions (매시간 + 계획 변경 시 요청)
  └─ precompute: D1 REST API로 읽기 → 기존 gateway·보고서 코드로 계산 → cloud_precomputed에 저장
Cloudflare Worker
  └─ 명령·정기 실행: 입력 지문 확인 → 맞으면 저장 결과 발송 / 아니면 기존 직접 계산
```

### 새 테이블 `cloud_precomputed` (추가형 migration)

| 열 | 내용 |
|---|---|
| `kind` | `recurring` / `weekly_cmd` / `recommend` / `daily_report` / `weekly_report` (기본 키) |
| `period_key` | 보고서는 `daily:20261128`처럼 대상 날짜를 넣는다. 명령은 빈 값 |
| `input_fingerprint` | 계산에 쓴 입력의 지문 |
| `computed_at` | 계산 시각(UTC) |
| `body` | 완성된 답장 문구 |

- 같은 `kind`는 덮어쓴다. 이력은 남기지 않는다(파생 자료라서).
- 기존 테이블, revision, fence 규칙은 바꾸지 않는다.

### 입력 지문

응답이 기대는 저장 자료가 바뀌었는지 Worker가 싸게 확인하는 값이다. SQL 1회로 아래 항목의 최신 행 번호와 행 수를 읽어 합친다.

- 계획 revision
- 보관·복원 이벤트
- 목표·정책 revision
- thesis revision
- 수동 입력(메리츠) revision
- cutover 상태

시세와 신호는 지문에 넣지 않는다. 대신 계산 시각으로 신선도를 본다.

### Worker가 저장 결과를 쓰는 조건

다음을 모두 만족하면 저장 결과를 쓴다. 하나라도 어긋나면 기존 방식으로 직접 계산한다.

1. 행이 있다.
2. `input_fingerprint`가 지금 지문과 같다(계산 뒤 계획 변경 없음).
3. 계산된 지 2시간 이내다. 매시간 실행에 GitHub 예약 지연(5~30분)을 더한 값이다.
4. 보고서는 `period_key`가 오늘 보고서와 같다.

답장 첫 줄에는 `🕘 기준 HH:MM KST`를 붙인다. 직접 계산한 답장에는 붙이지 않는다.

### Actions `precompute` workflow (새 파일)

- 실행 시점
  - 매시간 예약
  - 평일 07:10 KST 예약(일간보용)
  - 수동 실행
  - Worker의 요청(`workflow_dispatch` API)
- 동시 실행은 하나로 묶는다(`concurrency`). 요청이 몰려도 마지막 계산만 남는다.
- D1 접근은 기존 `production` Environment의 Cloudflare 토큰을 쓴다(D1 권한 있음).
- 공개 저장소라 실행 로그가 공개된다. 로그에는 종류별 성공/실패, 글자 수, 소요 시간만 출력한다. 응답 문구, 종목, 금액은 출력하지 않는다.
- D1 REST 어댑터
  - Worker의 D1과 같은 `prepare/bind/first/all/run/batch` 모양으로 만든다.
  - 쓰기는 `cloud_precomputed`와 시세·신호 캐시(`cloud_market_cache`)만 허용한다. 다른 쓰기는 예외로 막는다. 계획이나 발송 상태를 Actions가 바꿀 수 없게 하기 위해서다.
- 계산은 기존 코드를 그대로 쓴다. 답장 문구 생성 부분을 함수로 분리하고, Worker와 Actions가 같은 함수를 부른다.

### 계획 변경 시 재계산 요청

- Worker가 계획을 바꾸는 명령이 성공하면 GitHub API에 이 workflow 실행을 요청한다.
  - 대상 명령: `/모으기설정`·`추가`·`변경`·`삭제`·`복원`, `/모으기시점` 반영, `/목표` 저장, `/추천적용`, thesis 저장
- 필요한 것: 사용자가 GitHub fine-grained token을 만든다.
  - 저장소: `account-bot-public` 하나
  - 권한: Actions 읽기·쓰기만
  - 이 토큰을 Worker secret `GITHUB_DISPATCH_TOKEN`에 넣는다. 넣는 방법은 단계 4에서 안내한다.
- 요청이 실패해도 명령 결과에는 영향이 없다. 다음 매시간 계산에서 따라잡는다.
- 요청은 외부 호출 1건이다. CPU 비용은 작다.

### 일간보·주간보

- Actions가 07:10 KST와 매시간 실행 때 오늘 보고서를 미리 만든다.
- 08:00 정기 실행은 위 조건에 맞으면 저장 문구를 기존 outbox(발송 대기열)에 넣는다. 아니면 기존 방식으로 직접 계산한다.
- 기간 선점(claim), outbox, 한 번만 발송 규칙은 그대로다. 바뀌는 것은 문구를 어디서 가져오느냐뿐이다.
- 발송 뒤의 신호 갱신은 Worker에서 빼고 Actions 매시간 실행에서 한다.

## 범위 밖

- `/추천적용`: 적용 시점에 다시 검증해야 하므로 Worker가 계속 직접 계산한다(현재 무거움). 이후 별도 검토한다.
- 가벼운 명령(`/help` 9ms)의 고정 비용: 단계 1에서 `localeCompare`만 먼저 처리한다. 나머지는 측정 뒤에 정한다.
- `/assets`, `/rebalance`, `/분석`, `/종목` 등: 측정상 한도 근처라 이번에는 제외한다. 운영 측정에서 넘으면 같은 방식으로 추가한다.

## 제약

- 주문·계좌 연동 추가 없음
- 텔레그램 토큰은 Worker에만 둔다. Actions는 텔레그램에 보내지 않는다.
- 비밀값과 개인 자료는 저장소와 로그에 넣지 않는다.
- 기존 DB schema, idempotency, `UNKNOWN` 전송 규칙은 바꾸지 않는다. 새 테이블은 추가형 migration으로만 만든다.
- 운영 배포와 migration은 단계마다 승인을 받는다.
- 유료 서비스는 쓰지 않는다.
  - 공개 저장소 Actions는 무료다.
  - D1 읽기량은 시간당 수천 행 수준으로 Free 한도(하루 500만 행)보다 훨씬 작다.

## 단계와 완료 기준

1. **`localeCompare` 제거**
   - 정렬 순서가 같은 자체 비교 함수로 바꾼다. 직접 계산 경로에도 이득이다.
   - 완료 기준
     - 실제 쓰는 문자 범위(영문 대소문자, 숫자, `.` `-` `:` `_` 공백, 한글)의 무작위 문자열 수만 개에서 기존 `localeCompare`와 결과가 같다.
     - 전체 테스트 통과
     - 운영 측정에서 `/모으기` CPU가 내려간 수치를 보고한다.
2. **답장 생성 분리와 D1 REST 어댑터** (운영 영향 없음)
   - 완료 기준
     - 같은 자료와 시각에서 Actions 경로로 만든 문구가 Worker 직접 계산 문구와 바이트 단위로 같다. 5종 모두 테스트한다.
     - 허용 밖 쓰기가 어댑터에서 거부된다.
     - 전체 테스트 통과
3. **테이블과 Worker 읽기 경로** (migration과 배포 승인 필요)
   - 완료 기준
     - 테스트: 조건 4가지 각각이 어긋나면 직접 계산하고, 맞으면 저장 문구와 기준 시각이 나온다.
     - 운영 migration 전에 Time Travel bookmark(복구 지점)를 기록하고, migration 뒤 기존 행 수가 그대로다.
     - 배포 뒤 webhook 403이 나온다.
4. **precompute workflow**
   - 완료 기준
     - 수동 실행이 성공하고 5종의 행이 저장된다.
     - 로그에 문구, 종목, 금액이 없다.
     - 운영 `/모으기`에 기준 시각이 붙고, CPU가 10ms 미만이다(`logs`로 확인).
5. **계획 변경 시 재계산 요청** (사용자가 토큰을 만들고 Worker secret에 넣어야 함)
   - 완료 기준
     - 테스트: 변경 명령 성공 시 요청 1건이 나가고, 실패해도 명령 결과는 같다.
     - 운영: `/모으기설정` 뒤 몇 분 안에 `/모으기`가 새 계획으로 나온다.
6. **보고서와 신호 갱신 이전**
   - 완료 기준
     - 다음 평일 08:00 일간보가 제시간에 한 번만 도착한다.
     - 정기 실행 CPU가 10ms 미만이다.
     - 신호가 매시간 갱신된다(캐시 시각으로 확인).
7. **문서화**: 단계별 측정값, 결정, 남은 이슈를 이 문서와 상위 문서에 기록한다.

## 되돌리기

- Worker: Actions `rollback`으로 직전 버전에 돌아간다. 저장 결과를 읽지 않으면 기존과 똑같이 동작한다.
- Actions: workflow를 끄면 저장 결과가 2시간 뒤 쓸 수 없게 되고, Worker가 직접 계산으로 돌아간다.
- 테이블: 남겨 두어도 영향이 없다. 지우려면 별도 승인을 받는다.

## 확인이 필요한 것

- 저장 결과 사용 기한 2시간이 괜찮은지
- 단계 5의 GitHub 토큰을 Worker에 넣는 것에 동의하는지

## 단계별 기록

### 1단계 코드 (2026-11-27)

- 사용자가 설계를 확인했다("진행해", 2026-11-27). 사용 기한 2시간과 단계 5의 토큰도 이대로 진행한다.
- 추가: `deploy/cloudflare-js/collate.mjs` `collate(a, b)`
  - 문자열 정렬 규칙(root collation)을 직접 계산한다. 다음 문자에서 `localeCompare`와 같은 결과를 낸다.
    - 출력 가능한 ASCII: 기호 < 숫자 < 영문. 대소문자는 마지막에 비교하고 소문자가 앞이다.
    - 한글 완성형 음절: 영문 뒤, 글자 코드 순
  - 그 밖의 문자가 하나라도 있으면 `localeCompare`로 넘긴다. 그래서 순서는 절대 바뀌지 않는다.
- 교체: `localeCompare` 16곳
  - `aggregation`, `allocation-policy`, `cloud-gateway`, `command-router`, `plan-history`, `rebalance`
- 테스트 `tests/cloud_js_collate.test.mjs` 3개
  - 무작위 문자열 10만 쌍이 `localeCompare`와 같다. 작업 중 별도로 30만 쌍도 확인했다.
  - 실제 키 모양(종목 키, 증권사 이름, 한글 묶음 이름)과 모델 밖 문자(악센트, 이모지, 탭, 자모)의 정렬 결과가 같다.
  - Worker 모듈에 `localeCompare` 직접 호출이 남지 않았다.
- 결과
  - JS 180개 통과
  - Python 233개 통과·1개 건너뜀
  - ruff 통과, 이관 점검 통과
  - 번들 생성 성공(312.28 KiB)
- 로컬 첫 실행 CPU (2단계-가 방식, ms)

| 명령 | 변경 전 | 변경 후 |
|---|---|---|
| `/모으기` | 45~47 | 31~34 |
| `/추천` | 44~46 | 18~22 |
| `/weekly` | 39~51 | 30~42 |
| `/help` | 5 | 5 |
| `/policy` | 5~8 | 4~5 |

### 1단계 배포 (2026-11-27)

- Actions `deploy` run #29 (master `3ecc950`): Worker 테스트 통과, 새 버전 `58109861-6554-4359-be47-953dd27561de` 운영 100%, webhook 무인증 POST 403.
- 되돌릴 직전 버전: `4b08901d-819a-43de-9a32-308d523b22c3`

### 1단계 운영 측정 (2026-11-27, Actions `logs` run #31)

| 시각 (KST) | 버전 | `/모으기` CPU |
|---|---|---|
| 11/27 14:09 | 이전 | 40ms |
| 11/27 19:57 | 이전 | 33ms |
| 11/27 20:13 | 새 버전 `58109861` | 39ms |

- 판단: 운영에서는 줄어든 것이 보이지 않는다. 새 버전 측정이 1건뿐이고, 이전 버전 값도 33~40ms로 흔들린다.
- 로컬에서는 약 12ms가 줄었다. 운영 실행 환경(workerd)에서는 정렬 규칙 초기화가 Node보다 싼 것으로 보인다. 원인은 확인하지 못했다.
- 정렬 결과는 같으므로 변경은 유지한다(되돌릴 이유 없음).
- 1단계 완료 기준(운영 CPU 감소)은 충족하지 못했다.
- 안 A의 본 작업(2~6단계)은 이 계산 자체를 Worker 밖으로 옮기므로 영향을 받지 않는다.

### 2단계 코드 (2026-11-27)

운영 Worker 동작은 바뀌지 않는다. 새 파일은 Worker 번들에 들어가지 않는다(번들 312.29 KiB, 이전과 같음).

#### 답장 생성 분리

- `command-router.mjs`
  - `PRECOMPUTED_COMMANDS`: `recurring`, `weekly`, `recommend`
  - `renderCommand(command, gateway)`: 기존 명령 처리 함수를 인자 없이 부른다. 그래서 같은 문구가 나온다.
- `operating-worker.mjs`: 정기 보고서 문구 작성을 `buildReportText(job, gateway)`로 분리했다. 정기 실행이 이 함수를 쓴다(동작 동일).

#### `deploy/cloudflare-js/d1-rest.mjs` (Actions용 D1 접속)

- Worker의 D1 바인딩과 같은 모양이다: `prepare/bind/first/all/run/raw/batch`
- 실행 전 검사(`statementKind`)
  - 읽기(`SELECT`/`WITH`)는 쓰기 단어가 없을 때만 허용한다.
  - 쓰기는 `cloud_precomputed`·`cloud_market_cache`에 대한 `INSERT`(+`ON CONFLICT DO UPDATE`)만 허용한다.
  - 여러 문장, `REPLACE`, `PRAGMA` 등은 거부한다. 문자열 안의 단어는 무시한다.
  - 거부된 문장은 네트워크로 보내지 않는다.
- 오류 메시지에는 HTTP 상태와 오류 코드만 넣는다. SQL과 값은 넣지 않는다(공개 로그 대비).

#### `deploy/cloudflare-js/precompute.mjs`

- `inputFingerprint(db)`: SQL 1회로 다음 항목의 행 수·마지막 행 번호를 합친다.
  - 계획(+버전 합계), 계획 revision, 계획 범위, 보관 이벤트
  - 목표 버전·revision, thesis revision, 수동 입력 revision
  - cutover 상태
- `computeAll(env)`
  - 명령 3종과 그날의 보고서를 만든다. 일간보는 평일, 주간보는 설정 요일만 만든다(`dueJobs`와 같은 규칙).
  - 시작과 끝의 지문이 다르면 아무것도 남기지 않는다(`stable: false`).

#### 테스트 `tests/cloud_js_precompute.test.mjs` 4개

- 바이트 비교: 이관 fixture에 다음을 넣고 비교한다.
  - 자료: 계획 8개 추가·1개 변경, 수동 입력(메리츠) 계획, 신호 6개
  - Actions 경로: D1 REST 어댑터 → 가짜 REST(같은 SQLite)
  - Worker 경로: 실제 webhook 처리와 정기 실행이 텔레그램으로 보낸 문구
  - 결과: 두 경로의 출력이 바이트 단위로 같다.
    - 명령 3종: 금요일·토요일 두 시점
    - 금요일 08:00 일간보, 토요일 09:00 주간보
- 지문: 계획 설정·목표 저장·보관·복원마다 바뀌고, `/모으기` 조회로는 바뀌지 않는다.
- 계산 도중 계획이 바뀌면 결과를 버린다.
- 어댑터: 허용 밖 쓰기 13가지를 보내기 전에 거부하고, 오류 메시지에 값이 새지 않는다.

#### 작업 중 고친 것

- 테스트 안의 명령 형식 오류: `/모으기설정 AMD 30USD` → 숫자만
- 테스트 요청 번호 중복

코드는 바꾸지 않았다.

#### 결과

- JS 184개 통과
- Python 233개 통과·1개 건너뜀
- ruff 통과, 이관 점검 통과

**2단계 완료.**

#### 남은 확인 (4단계에서)

- 운영 Worker secret 이름: 키움·지문 값이 secret에 있으면 Actions 계산에도 같은 값이 필요하다. 값은 보지 않고 이름만 확인한다.

### 3단계 코드 (2026-11-28)

#### 테이블

- `deploy/cloudflare/migrations/2026-11-28-precomputed.sql`: `cloud_precomputed`
  - 추가형이다. trigger는 없다. 파생 자료라서 덮어쓴다.
  - `kind`는 5종만 허용하고 길이 상한을 둔다.
- `schema.sql`에도 같은 정의를 추가했다.

#### `deploy/cloudflare-js/precomputed-store.mjs` (Worker가 쓰는 작은 모듈)

- `inputFingerprint`: `precompute.mjs`에서 옮겼다.
- `usablePrecomputed(db, kind, { now, periodKey })`: 아래 중 하나라도 해당하면 `null`을 돌려준다. 그러면 Worker가 직접 계산한다.
  - 행이 없다.
  - 테이블이 없다(migration 전).
  - 기간 키가 다르다.
  - 2시간을 넘었다.
  - 계산 시각이 미래다.
  - 지문이 다르다.
- `asOfLine`: `🕘 11/27 07:10 KST 기준`
  - 설계는 시:분이었지만 자정 전후가 헷갈리지 않게 날짜를 넣었다.
- `storePrecomputed`: Actions 작업이 저장할 때 쓴다(`INSERT … ON CONFLICT DO UPDATE`).

#### Worker 연결

- `routeUpdate`
  - `/모으기`·`/weekly`·`/추천`을 인자 없이 보내면 `gateway.precomputedReply`를 먼저 본다.
  - 저장된 결과가 있으면 그 문구를 보낸다(`mutationAttempted: false`, 기존 outbox 경로).
  - 없거나 오류가 나면 기존 계산을 한다.
- `operating-gateway`: `precomputedReply`를 붙인다. DB 조회는 2회다(결과 1, 지문 1).
- 정기 보고서는 아직 연결하지 않았다(6단계).
- Worker 번들: 315.46 KiB. Actions 전용 코드(`d1-rest`, `computeAll`)는 들어가지 않는다.

#### 테스트

`tests/cloud_js_precompute.test.mjs`에 1개를 추가했다(총 5개).

- REST 어댑터로 저장한 결과를 Worker가 `기준 시각 + 저장 문구`로 보낸다(3종).
- 저장 문구와 직접 계산한 문구는 같다.
- 다음 경우에는 직접 계산 결과가 나온다.
  - 인자가 있을 때
  - 2시간 1초 뒤, 계산 시각 이전
  - 기간 키가 다를 때
  - 계획 변경 뒤
  - 테이블이 없을 때
- 조건이 다시 맞으면 저장 결과로 돌아온다.

#### 결과

- 검증
  - JS 185개 통과
  - Python 233개 통과·1개 건너뜀
  - ruff, 이관 점검 통과
- 로컬 첫 실행 CPU (2단계-가 방식, 저장 결과가 있을 때, ms)

| 명령 | 직접 계산 | 저장 결과 |
|---|---|---|
| `/모으기` | 31~34 | 4.8~5.9 |
| `/weekly` | 30~42 | 4.4~4.8 |
| `/추천` | 18~22 | 4.0~5.3 |
| `/help` (참고) | — | 4.2~4.5 |

- 운영 `/help`가 9ms이므로 운영에서는 저장 결과 응답도 9ms 안팎으로 예상한다. 한도에 가깝다. 고정 비용 문제는 남는다.

#### 남은 것 (승인 후)

- 운영 migration
- 배포 뒤 webhook 403 확인
- Actions가 아직 결과를 만들지 않으므로 배포해도 운영 동작은 같다.

### 3단계 운영 반영 (2026-11-28)

- Actions `migrate` run #32 (`2026-11-28-precomputed.sql`)
  - 복구 지점(bookmark): `0000007b-00000000-00005131-ecfa9cc21220e8456ff972e88ccafe55`
  - 적용 전후 계획 85·revision 265·outbox 145행이 같다. DB 객체는 135 → 137로 늘었다(테이블과 자동 인덱스).
  - `cloud_precomputed` 생성 확인
- Actions `deploy` run #33 (master `c4a1ec7`)
  - Worker 테스트 통과
  - 새 버전 `873d542c-f689-46aa-830f-81821b759bbe` 운영 100%
  - webhook 무인증 POST 403
- 되돌릴 직전 버전: `58109861-6554-4359-be47-953dd27561de`
- 저장된 결과가 아직 없으므로 운영 동작은 이전과 같다.
- **3단계 완료.**

### 4단계 코드 (2026-11-29)

#### `.github/workflows/precompute.yml`

- 실행 시점
  - 매시간 7분
  - 평일 07:10 KST(`10 22 * * 0-4` UTC)
  - 수동 실행
- 동시 실행은 하나로 묶는다(`precompute-production`, 취소 없음).
- `production` Environment의 Cloudflare 토큰을 쓴다. master에서만 돈다.
- npm 설치가 없다. Node 22만 쓴다.

#### `scripts/cloud/precompute-run.mjs`

1. 운영 Worker secret **이름**을 Cloudflare API로 읽는다. 텔레그램 4개 외의 이름이 있으면 멈춘다(종료 코드 2). 이 작업이 재현할 수 없는 값이 있으면 Worker와 다른 결과가 나올 수 있기 때문이다.
2. 설정은 `wrangler.production.json`의 `vars`를 그대로 쓴다. 외부 호출은 모두 막는다. 운영에서는 공개 시세가 꺼져 있다.
3. `computeAll` 결과 중 명령 3종만 저장한다. 보고서는 6단계 전까지 계산만 하고 저장하지 않는다.
4. 로그에는 종류, 글자 수, 저장 여부, D1 조회 횟수, 소요 시간만 남긴다. 실패 메시지는 이 코드가 만든 문구가 아니면 오류 종류만 출력한다.

#### 테스트 1개 추가 (총 6개)

- 계좌 지문이 없는 fixture를 쓴다(운영과 같은 조건).
- 실행 스크립트가 0으로 끝나고, 명령 3종만 저장한다.
- 로그에 종목, 금액 기호, 원, Thesis, HTML이 없다.
- 예상 밖 secret이 있으면 2로 끝나고 아무것도 저장하지 않는다.

#### 결과

- 네트워크를 차단한 상태에서 JS 186개 통과
- Python 233개 통과·1개 건너뜀
- ruff, 이관 점검 통과

### 4단계 첫 실행 (2026-11-29, Actions `precompute` run #1, 수동)

- master에 올린 시점(`08c13d5`)부터 예약 실행이 켜졌다. 첫 실행은 바로 수동으로 돌려 확인했다.
- secret 이름 검사 통과: 텔레그램 4개뿐이다. 그래서 운영 설정만으로 Worker와 같은 계산이 된다.
- 저장
  - `recurring` 4067자
  - `weekly_cmd` 2248자
  - `recommend` 1163자
  - 일요일이라 보고서는 없다.
- D1 조회 160회, 40.3초. REST 왕복이 1회 약 0.25초다.
- 공개 로그에는 종류·글자 수·횟수·시간만 나왔다.
- 남은 확인: 운영 `/모으기`에 기준 시각 줄이 붙는지, CPU가 10ms 미만인지

### 4단계 이슈: 예약 실행이 돌지 않음 (2026-11-29)

- 증상: 사용자가 20:16 KST에 `/모으기`·`/추천`·`/weekly`를 보냈는데 기준 시각이 붙지 않았다.
  - CPU 39·30·23ms, 직접 계산
  - 저장 결과는 16:39 KST에 만든 것(약 3.6시간 전)이라 2시간 기한이 지나서 직접 계산했다. 설계대로 동작한 것이다.
- 원인: `precompute.yml`의 매시간 예약(`7 * * * *`)이 16:39~20:17 KST 사이에 한 번도 돌지 않았다.
  - 확인한 것: workflow 상태는 `active`, 기본 브랜치는 `master`
  - GitHub 예약 실행은 지연되거나 빠질 수 있다고 알려져 있다. 새 예약이 처음 잡히기까지 시간이 걸리는 것인지는 확인하지 못했다.
- 조치: 수동 실행을 다시 돌려 운영 측정을 이어 간다.
- 대안: 사용자에게 보고하고 결정을 받는다.

### 4단계 운영 측정 (2026-11-29, Actions `logs` run #35, 수동 재계산 run #2 뒤)

| 시각 (KST) | 명령 | CPU | 비고 |
|---|---|---|---|
| 20:16 | `/모으기` | 39ms | 직접 계산(저장 결과 기한 지남) |
| 20:16 | `/추천` | 30ms | 직접 계산 |
| 20:16 | `/weekly` | 23ms | 직접 계산 |
| 20:32 | `/모으기` | **14ms** | 저장 결과, 새 인스턴스 첫 요청 |
| 20:33 | `/추천` | **7ms** | 저장 결과 |
| 20:33 | `/weekly` | **7ms** | 저장 결과 |

- 판단
  - 저장 결과를 쓰면 무거운 명령도 가벼운 명령 수준이 된다.
  - 새 인스턴스의 첫 요청은 14ms로 아직 한도를 넘는다. 이는 `/help`의 9ms와 같은 고정 비용 문제다.
  - 4단계 완료 기준 중 "CPU 10ms 미만"은 첫 요청에서 충족하지 못했다. 이어지는 요청은 충족했다.
- 남은 이슈
  - 고정 비용(첫 요청): 6단계 뒤 별도로 측정·검토한다.
  - 예약 실행이 돌지 않는 문제: B안으로 보완한다(아래).

### 5단계 앞당김: 재계산 요청 (B안, 사용자 결정 2026-11-29)

- 결정: 예약 실행을 믿기 어려우므로 5단계(계획 변경 시 재계산)를 앞당긴다. 저장 결과를 못 써서 직접 계산한 경우에도 재계산을 요청한다.
- 추가: `deploy/cloudflare-js/precompute-dispatch.mjs`
  - `requestPrecompute(env)`: GitHub `workflow_dispatch` API로 `precompute.yml`을 실행한다(`ref: master`).
  - 토큰이나 저장소 설정이 없으면 아무것도 하지 않는다. 실패는 무시한다.
- 연결
  - `routeUpdate`가 저장 결과를 못 쓴 경우 `precomputeMiss`를 돌려준다.
  - Worker는 답장을 보낸 **뒤** 다음 경우에 요청한다: 계획을 바꾸는 명령(`mutationAttempted`), 또는 `precomputeMiss`
  - `ctx.waitUntil`을 쓴다. 답장을 늦추지 않는다.
- 설정
  - `wrangler.production.json`에 `PRECOMPUTE_REPOSITORY`(공개 저장소 이름)를 추가했다.
  - 토큰은 사용자가 Worker secret `GITHUB_DISPATCH_TOKEN`으로 넣는다.
  - Actions 실행 스크립트의 secret 허용 목록에 이 이름을 추가했다. 계산 결과에 영향이 없기 때문이다.
- 동시 요청: workflow `concurrency`가 실행 1개와 대기 1개만 남긴다. 그래서 요청이 몰려도 실행은 많아야 2번이다.
- 테스트 1개 추가 (총 7개)
  - 저장 결과가 없을 때 답장 뒤 요청 1건이 나간다(주소, 방식, 인증, 본문).
  - 저장 결과가 있을 때와 `/help`에는 요청하지 않는다.
  - 계획 변경 3번(GitHub 204·500·네트워크 오류)에서 모두 요청하고, 답장은 정상이다.
  - 토큰이 없거나 형식이 틀리면 요청하지 않는다.
- 결과
  - 네트워크 차단 상태에서 JS 187개 통과
  - Python 233개 통과·1개 건너뜀
  - ruff, 이관 점검 통과
  - 번들 317.01 KiB

### B안 배포 (2026-11-29)

- 사용자가 GitHub fine-grained token을 만들어 Worker secret `GITHUB_DISPATCH_TOKEN`에 넣었다(사용자 보고).
- Actions `deploy` run #36 (master `161da53`)
  - Worker 테스트 통과
  - 새 버전 `435d036b-ef74-4f6c-b610-6460d14a8015` 운영 100%
  - webhook 무인증 POST 403
- 되돌릴 직전 버전: `873d542c-f689-46aa-830f-81821b759bbe`
- 남은 확인: 실제 요청이 `precompute` 실행을 만드는지(실행 기록의 이벤트가 `workflow_dispatch`이고 Worker 요청 직후에 생기는지)

### B안 확인 1차 (2026-11-30, Actions `logs` run #37)

- 예약 실행: 11/29 16:39 KST 이후 12시간 동안 `schedule` 실행은 01:53, 08:03 KST 두 번뿐이었다. 매시간이 아니다.
- 08:00 일간보(직접 계산): CPU 35ms
- 08:38 `/모으기`: CPU 20ms
  - 08:03 KST에 계산한 결과가 있었으므로 저장 결과를 썼을 가능성이 크다.
  - 그 뒤 `workflow_dispatch` 실행이 없었다. 저장 결과를 썼다면 요청하지 않는 것이 맞다.
  - 기록만으로는 저장 결과를 썼는지 구분할 수 없다. 사용자 화면의 기준 시각 줄로 확인한다.
- 재계산 요청이 실제로 Actions 실행을 만드는지는 아직 확인하지 못했다. 저장 결과가 없거나 오래됐을 때, 또는 계획 변경 때 확인한다.
- 개선 후보: 요청 기록에 저장 결과 사용 여부와 재계산 요청 결과를 남긴다(명령 이름처럼 값 없이 `pre=hit`·`pre=miss`·`dispatch=ok`).
