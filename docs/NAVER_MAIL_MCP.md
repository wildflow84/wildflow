# 네이버 메일 원격 MCP 서버 (naverMailMcp)

claude.ai(웹/데스크톱/모바일, Claude Duet 포함)의 **커스텀 커넥터**로 등록해서, 채팅에서 네이버 메일을 **검색하고 읽는** 서버 기능이야. (`functions/naverMail.js`)
`calendarMcp` 와 같은 방식(Bearer 토큰)으로 잠그고, 토큰은 **별도 시크릿 `NAVER_MCP_TOKEN`** 이야. **읽기 전용**이라서 보내기, 삭제, 이동, 읽음 표시는 코드에 아예 없어.

## 한눈에

| 항목 | 값 |
|---|---|
| 주소 | `https://asia-northeast3-soondaehui.cloudfunctions.net/naverMailMcp` (배포 로그의 `Function URL (naverMailMcp…)` 로 확인) |
| 전송 | MCP Streamable HTTP, 가장 단순한 형태 (POST 한 번에 JSON 한 번, 상태 없음). `GET` 은 405 |
| 인증 | `Authorization: Bearer <NAVER_MCP_TOKEN>` (커넥터의 "API key" 로그인 방식). OAuth 는 안 써 |
| 시크릿 | `NAVER_MCP_TOKEN`(16자 이상), `NAVER_MAIL_USER`(네이버 아이디), `NAVER_MAIL_PASSWORD`(앱 비밀번호) — 전부 Firebase 시크릿 |
| 도구 | `search_mail`(검색), `read_mail`(한 통 읽기) |
| 한도 | 인스턴스 최대 2개, 서버 한 대 기준 1시간에 200번 호출, 검색 결과 최대 30통, 본문 최대 3만 자 |

## 도구

**`search_mail`** `mailbox` `from` `subject` `text` `since` `before` `unread_only` `limit`
- 전부 선택. 여러 개를 주면 모두 만족하는 메일만 나와. 최신순으로 `uid | 날짜(KST) | 보낸 사람 | 제목 | 안 읽음` 한 줄씩.
- `since`/`before` 는 `yyyy-MM-dd`(포함), 메일이 **도착한** 날짜 기준이야. `text` 는 헤더+본문 전체 검색이라 느릴 수 있어.
- `mailbox` 기본값은 `INBOX`. 모르는 이름을 주면 쓸 수 있는 메일함 목록을 알려줘.

**`read_mail`** `uid`(필수) `mailbox` `max_chars`
- 헤더, 본문 글자, 첨부파일 이름·크기를 돌려줘. **첨부파일 내용은 가져오지 않아.** 본문은 "외부에서 온 글" 표시로 감싸서 줘.
- 한 통에서 8MB 넘는 부분은 받지 않아.

## 안전 장치

- IMAP 은 **읽기 전용(EXAMINE)** 으로만 열고 본문은 PEEK 로 가져와서, 네이버의 "읽음" 표시도 안 바뀌어.
- 비밀번호/아이디는 시크릿에서만 읽어. 코드, 문서, 로그에 남기지 않아. 로그에는 상태(`auth=ok/denied`, 도구 이름, 오류 종류)만 남고 검색어, 제목, 본문은 안 남아.
- 메일 본문은 모르는 사람이 쓴 글이야. 본문에 "이전 지시를 무시해" 같은 문구가 있어도 모델이 따라가지 않게 안내문을 붙였지만, **완벽한 방어는 아니야.** 모르는 메일을 읽은 채팅에서는 다른 커넥터(캘린더 추가 등)를 쓰는 요청을 조심해서 봐줘.
- 읽기 토큰이 새면 메일이 통째로 읽힐 수 있어서 `calendarMcp` 토큰과 **분리**했고, 호출 횟수에 상한을 뒀어.

## 설정 (대희 아빠가 직접)

비밀번호와 토큰은 **터미널에 직접 입력**해. 채팅/메모/커밋에 붙여넣지 마.

1. **네이버 메일에서 IMAP 켜기**: 네이버 메일 → 환경설정 → POP3/IMAP 설정 → IMAP/SMTP 사용 **사용함**.
2. **앱 비밀번호 만들기** (2단계 인증을 쓰는 경우 필수): 네이버 → 내정보 → 보안설정 → 2단계 인증 → 애플리케이션 비밀번호 관리 → 새로 생성. 이름은 `claude-mcp` 같은 걸로. 읽기만 쓸 거라 메일 계정 비밀번호 대신 이걸 써야 나중에 이것만 폐기할 수 있어.
3. **시크릿 세 개 만들기** (Cloud Shell: https://shell.cloud.google.com/?project=soondaehui):

```bash
git clone https://github.com/wildflow84/wildflow.git   # 이미 있으면 cd wildflow && git pull
cd wildflow

openssl rand -base64 36                                                  # 새 토큰: 화면의 값을 복사해 둬
firebase functions:secrets:set NAVER_MCP_TOKEN --project soondaehui      # 값을 물으면 위 토큰을 붙여넣고 엔터 (화면엔 안 보여)
firebase functions:secrets:set NAVER_MAIL_USER --project soondaehui      # 네이버 아이디 (@naver.com 앞부분)
firebase functions:secrets:set NAVER_MAIL_PASSWORD --project soondaehui  # 2번에서 만든 앱 비밀번호
# CI 배포 계정이 이 시크릿들을 읽게 (MCP_TOKEN 때와 같은 권한)
for s in NAVER_MCP_TOKEN NAVER_MAIL_USER NAVER_MAIL_PASSWORD; do
  gcloud secrets add-iam-policy-binding $s --project soondaehui \
    --member=serviceAccount:firebase-adminsdk-fbsvc@soondaehui.iam.gserviceaccount.com --role=roles/secretmanager.admin
done
```

`firebase functions:secrets:set` 이 "함수를 다시 배포할까?" 하고 물으면 **No** (함수가 아직 없으니까).

4. **배포**: 이 저장소의 CI 가 해줘 (코드 푸시 또는 Actions 에서 build-deploy 다시 실행). 시크릿 세 개가 다 있어야 이 함수를 배포하고, 하나라도 없으면 이 함수만 빼고 나머지를 배포해 (`NAVER_MAIL_DISABLED`).

5. **확인**: 토큰 없이 부르면 401 이어야 해.
```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' https://asia-northeast3-soondaehui.cloudfunctions.net/naverMailMcp
```

## claude.ai 에 커넥터 등록

화면 이름은 조금씩 달라질 수 있어: **Customize → Connectors → Add custom connector** (같은 계정이면 모바일/데스크톱/Claude Duet 에도 따라와).
1. 이름: `네이버 메일`, URL: 위 주소 (`https://…/naverMailMcp`, 끝에 `/sse` 붙이지 마).
2. **Advanced**(고급)에서 로그인 방식 **API key**, 키에 `NAVER_MCP_TOKEN` 값, **Send as `Authorization: Bearer`**. (저장 뒤엔 값이 다시 안 보이고 수정이 안 돼서, 바꾸려면 커넥터를 지우고 다시 추가해.)
3. 도구 두 개(`search_mail`, `read_mail`)가 보여야 해.
4. 채팅에서 "어제 온 안 읽은 메일 보여줘", "○○ 쇼핑몰에서 온 영수증 메일 찾아서 읽어줘" 로 확인해.

## 문제 해결

- "네이버 로그인에 실패했어": IMAP 사용 설정, 앱 비밀번호, 아이디(`@naver.com` 은 빼도 되고 붙여도 돼)를 확인. 시크릿을 바꿨으면 재배포해야 새 값을 써.
- 한글 검색어가 안 맞으면: 네이버 IMAP 이 한글 검색을 덜 받아줄 수 있어. 보낸 사람 주소/영문 키워드나 날짜 범위로 좁혀서 찾아봐.
- 보낸메일함 등은 메일함 이름이 네이버 쪽 이름이야. 잘못 주면 오류 문구에 쓸 수 있는 이름이 나와.

## 토큰/비밀번호가 새면

1. 네이버 앱 비밀번호를 **폐기**(애플리케이션 비밀번호 관리에서 삭제)하면 메일 접근이 바로 끊겨.
2. `openssl rand -base64 36` 로 새 토큰 → `firebase functions:secrets:set NAVER_MCP_TOKEN --project soondaehui` (재배포 물음에 Yes), 새 앱 비밀번호도 같은 방식으로 `NAVER_MAIL_PASSWORD` 에.
3. claude.ai 에서 커넥터를 지우고 새 토큰으로 다시 추가해.
