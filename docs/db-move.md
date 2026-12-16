# DB 옮기기: movingtoon → mantrahome1

원본(movingtoon)은 읽기만 합니다. 확인이 끝날 때까지 지우지 마세요.
`service_role` 키는 채팅·메모·git 어디에도 붙이지 말고 `migrate.env` 와 Cloudflare 설정에만 넣습니다.

## 0. 준비 (이미 끝남)
- mantrahome1 에 `movingtoon_projects`, `movingtoon_usage_log` 테이블과 비공개 저장소 `studio` 생성
- 서버 코드가 `SUPABASE_TABLE_PREFIX`, `UID_ALIAS` 를 지원 (값이 없으면 지금과 똑같이 동작)

## 1. 코드 배포
푸시해서 Cloudflare 배포가 끝날 때까지 기다립니다.

## 2. 키 파일 만들기
프로젝트 폴더에 `migrate.env` 파일을 만듭니다 (git 에 올라가지 않습니다).

```
OLD_SERVICE_KEY=movingtoon 의 service_role 키
NEW_SERVICE_KEY=mantrahome1 의 service_role 키
```

키 위치: Supabase → 해당 프로젝트 → Project Settings → API Keys. Cloudflare 에는 새 방식 키(Publishable → `SUPABASE_ANON_KEY`, Secret → `SUPABASE_SERVICE_ROLE_KEY`)를 넣습니다. 옛 방식 키는 2027년 초에 폐기됩니다.

키 두 개 대신 `SUPABASE_ACCESS_TOKEN`(계정 액세스 토큰)이 환경변수나 `migrate.env` 에 있으면 스크립트가 키를 알아서 가져옵니다.

## 3. 복사 (이때부터 끝날 때까지 무빙툰 작업 멈추기)
프로젝트 폴더의 터미널에서:

```
node supabase/migrate-project.mjs --check
node supabase/migrate-project.mjs
```

약 2GB 를 내려받아 올리므로 인터넷 속도에 따라 오래 걸립니다. 중간에 끊기면 다시 실행하면 이어서 합니다.
마지막 줄에 `빠진 파일 0개, 빠진 작품 0개` 가 나와야 합니다. 함께 나오는 `UID_ALIAS=…` 줄을 복사해 둡니다.

## 4. mantrahome1 로그인 주소 추가
Supabase → mantrahome1 → Authentication → URL Configuration → Redirect URLs 에 추가:

```
https://movingtoonmake1.pages.dev/**
```

Site URL 은 홈페이지용이므로 바꾸지 않습니다.

## 5. Cloudflare 설정 바꾸기
바꾸기 전에 지금 값 세 개(URL, anon, service_role)를 되돌릴 수 있게 확인해 둡니다.
Cloudflare → Pages → movingtoonmake1 → Settings → Variables and Secrets:

| 이름 | 값 |
|---|---|
| `SUPABASE_URL` | `https://cxuhyaouqtnnebijuxcp.supabase.co` |
| `SUPABASE_ANON_KEY` | mantrahome1 의 Publishable 키 |
| `SUPABASE_SERVICE_ROLE_KEY` | mantrahome1 의 Secret 키 |
| `SUPABASE_TABLE_PREFIX` | `movingtoon_` |
| `UID_ALIAS` | 3번에서 나온 값 |
| `ALLOWED_EMAILS` | 비워 두면 Google 계정은 누구나 사용 (AI 비용은 내 키로 나감). 특정 사람만 쓰게 하려면 이메일을 쉼표로 적기 |

저장한 뒤 **Deployments → Retry deployment** 로 다시 배포해야 적용됩니다.

## 6. 확인
Ctrl+F5 → Google 로 다시 로그인 → 내 프로젝트 목록 6개 → 작품을 열어 그림·음성·영상 확인 → 저장 → AI 버튼 하나 시험.

문제가 있으면 5번의 값을 원래대로 돌리고 다시 배포하면 됩니다.

## 7. 마무리
- `migrate.env` 를 지웁니다.
- 새 DB 를 쓰기 시작한 뒤에는 복사 스크립트를 다시 실행하지 않습니다 (새 DB 에서 지운 작품이 되살아납니다).
- 며칠 써 보고 이상이 없으면 movingtoon 프로젝트를 일시정지하거나 삭제합니다.
