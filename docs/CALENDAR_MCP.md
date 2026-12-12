# 캘린더 원격 MCP 서버 (calendarMcp)

claude.ai(웹/데스크톱/모바일)의 **커스텀 커넥터**로 등록해서, 채팅에서 순대희 캘린더의 일정을 보고 추가하는 서버 기능이야. (`functions/mcp.js`)
`dailyDigest` 와 같은 방식(Bearer 토큰)으로 잠그고, 토큰은 **별도 시크릿 `MCP_TOKEN`** 이야. (`dailyDigest` 는 읽기 전용이라 토큰이 새도 일정이 안 바뀌고, 이건 쓰기가 되니까 일부러 분리했어.)

## 한눈에

| 항목 | 값 |
|---|---|
| 주소 | `https://asia-northeast3-soondaehui.cloudfunctions.net/calendarMcp` (배포 로그에 `Function URL (calendarMcp…)` 로도 찍혀) |
| 전송 | MCP Streamable HTTP, 가장 단순한 형태 (POST 한 번에 JSON 한 번, 상태 없음). `GET` 은 405 |
| 인증 | `Authorization: Bearer <MCP_TOKEN>` (커넥터의 "API key" 로그인 방식). OAuth 는 안 써 |
| 시크릿 | `MCP_TOKEN` (Firebase 시크릿), 16자 이상 |
| 도구 | `list_events`(기간 조회, 최대 31일), `add_event`(같이 보기 일정 하나 추가) |
| 인스턴스 | 최대 3개 (`maxInstances`), 읽기 결과 10분 캐시 |

## 도구

**`list_events`** `start_date`(필수) `end_date` `member`
- 한국시간 `yyyy-MM-dd`. 같이 보기 일정, 할 일, 공휴일을 날짜별로 글로 돌려줘. 마감이 지난 미완료 할 일은 기간의 첫 날에만 한 번 나와.
- `member` 는 할 일을 볼 사람의 이름표(또는 uid). 없으면 공간의 대표 구성원(방을 만든 사람). 일정은 사람과 상관없이 같이 보기 전체야.

**`add_event`** `title`·`date`(필수) `end_date` `start_time` `end_time` `location` `note` `member`
- 시각이 없으면 종일 일정. 며칠에 걸치면 `end_date`(최대 60일). 제목 200자, 메모 2000자까지.
- 항상 **같이 보기(shared)** 로 저장되고 `member` 가 만든 사람이야 (없으면 대표 구성원). 반복, 알림, 나만 보기는 안 돼.
- 같은 제목 + 같은 시작이 이미 있으면 새로 만들지 않고 알려줘 (재시도해도 중복 안 생김). 서버 한 대 기준 1시간에 30개까지.
- 앱에는 바로 보이고, 브리핑 파일(`docs/BRIEFING_DIGEST.md`)도 평소처럼 갱신돼. **상대에게 가는 푸시 알림은 안 가.** (앱에서 직접 만들 때만 가)

## 프라이버시

- 읽는 쪽은 `dailyDigest` 와 같은 계산을 써서 `visibility == 'shared'` 만 나오고, 쓰는 쪽은 항상 shared 야. 나만 보기 항목은 어떤 경우에도 안 나와 (`functions/mcp.test.js`).
- 로그에는 토큰, 일정 제목, 인자를 남기지 않고 상태(`auth=ok/denied`, 도구 이름)만 남겨.
- 일정 제목은 사용자가 쓴 글이라 채팅 모델에게는 그대로 데이터로 전달돼 (제목에 이상한 지시문이 적혀 있으면 모델이 따라갈 수 있다는 일반적인 주의).

## 설정 (대희 아빠가 직접)

토큰은 길고 랜덤하게 만들어서 **터미널에 직접 입력**해. 채팅/메모/커밋에 붙여넣지 마.

```bash
# Cloud Shell: https://shell.cloud.google.com/?project=soondaehui
git clone -b claude/calendar-todo-shared-app-xhpt7c https://github.com/wildflow84/wildflow.git   # 이미 있으면 cd wildflow && git pull
cd wildflow

openssl rand -base64 36                                              # 새 토큰: 화면의 값을 복사해 둬
firebase functions:secrets:set MCP_TOKEN --project soondaehui        # 값을 물으면 붙여넣고 엔터 (화면엔 안 보여)
# CI 배포 계정이 이 시크릿을 읽게 (DIGEST_TOKEN 때와 같은 권한)
gcloud secrets add-iam-policy-binding MCP_TOKEN --project soondaehui \
  --member=serviceAccount:firebase-adminsdk-fbsvc@soondaehui.iam.gserviceaccount.com --role=roles/secretmanager.admin
```

그 뒤 이 저장소의 CI 가 배포해줘 (코드를 푸시하거나 Actions 에서 build-deploy 를 다시 실행). 시크릿이 없으면 CI 는 이 함수만 빼고 배포해 (`MCP_DISABLED`).
`firebase functions:secrets:set` 이 "함수를 다시 배포할까?" 하고 물으면 **No** 로 해 (함수가 아직 없으니까).

배포 뒤 확인: 토큰 없이 부르면 401 이어야 해.
```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' https://asia-northeast3-soondaehui.cloudfunctions.net/calendarMcp
```

## claude.ai 에 커넥터 등록

Anthropic 문서 기준 (화면 이름은 조금씩 달라질 수 있어): **Customize → Connectors → Add custom connector** (모바일/데스크톱도 같은 계정이면 따라와).
1. 이름: `순대희 캘린더`, URL: 위 주소 (`https://…/calendarMcp`, 끝에 `/sse` 를 붙이지 마).
2. **Advanced**(고급)를 열어, 로그인 방식에서 **API key** 를 고르고 키에 `MCP_TOKEN` 값을 넣어. **Send as 는 `Authorization: Bearer`** 로 두면 앞에 `Bearer ` 를 알아서 붙여줘. (헤더 방식이라면 값이 `Bearer <토큰>` 이어야 해. 값은 입력한 그대로 보내고 저장 뒤엔 다시 안 보여.)
3. 추가하면 도구 두 개(`list_events`, `add_event`)가 보여야 해. 인증 설정은 저장 뒤 수정이 안 돼서, 바꾸려면 커넥터를 지우고 다시 추가해.
4. 채팅에서 "이번 주 일정 알려줘", "12월 24일 저녁 7시에 가족 식사 일정 추가해줘" 로 확인해.

참고:
- 무료 플랜은 커스텀 커넥터를 1개만 쓸 수 있어. 팀/엔터프라이즈에서는 조직 전체가 같은 토큰을 써.
- 연결은 사용자의 기기가 아니라 Anthropic 클라우드에서 들어와. 그래서 주소가 인터넷에서 열려 있어야 하고(`invoker: public`), 막는 건 토큰이야.

## 토큰이 새면

1. `openssl rand -base64 36` 로 새 토큰 → `firebase functions:secrets:set MCP_TOKEN --project soondaehui` (재배포 물음에 Yes).
2. claude.ai 에서 커넥터를 지우고 새 토큰으로 다시 추가해.
3. 새 일정이 이상하게 늘었으면 `createdVia: 'mcp'` 필드로 골라낼 수 있어 (Firestore 콘솔에서 items 필터).
