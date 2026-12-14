# spec-lens

front-service(웹·웹뷰), mobile-android, mobile-ios 코드베이스에 대해 슬랙에서 질문하면 코드 근거와 함께 답하는 RAG 봇.
모델은 모두 Ollama로 로컬에서 돌리는 오픈웨이트 모델이라 코드가 외부 API로 나가지 않는다.

## 구조

```
인덱서 (레포마다 따로 만들고 따로 저장. 기본값: git fetch 후 front-service는 origin/main, 앱 레포는 origin/develop)
  1. 작업 트리가 아니라 커밋에서 파일을 읽음 → 출처 링크의 커밋과 내용이 항상 일치
     - front-service: packages/*/src 의 .ts/.tsx (생성된 types/api/*.d.ts, 테스트, 스토리 제외)
     - mobile-android: .kt (테스트, debug/, buildSrc/ 제외)
     - mobile-ios: Modules/, Sources/ 의 .swift (테스트, SwiftGen 생성 파일, Sources/Debug 제외)
     - .md 문서 (용어집, ADR, 스펙 등. .claude/.github, static/hosts.md 제외)
  2. 최상위 심볼(enum, type, 함수, 클래스, 상수 맵…) 단위로 자름. 바로 위의 문서 주석 포함
     - TypeScript: AST로 자름
     - Kotlin·Swift: 줄 맨 앞에서 시작하는 선언부터 다음 선언 앞까지 (두 앱 레포 파일의 99.9%가 이 규칙으로 나뉨)
     - 4,000자가 넘는 심볼은 내부 문장(TS)이나 멤버 선언(Kotlin·Swift) 단위로 약 3,000자씩 나눔 ("부분 3/18")
     - "use client", `export default Name`, import, 파일 머리말은 제외
     - 이웃한 짧은 상수(200자 미만)는 한 청크로 합침. 타입 정의는 짧아도 따로 둠
  3. 메타데이터: 레포, 패키지, 도메인(기능 폴더), import로 참조하는 심볼의 정의 위치(front-service)
  4. 청크 안의 화면 문구 키를 한글 문구로 풀어서 덧붙임
     - front-service: t("KEY") → ko/translation.json
     - mobile-android: R.string.KEY → values-ko/strings.xml
     - mobile-ios: L10n.name → 생성 파일에서 키를 찾아 ko.lproj/Localizable.strings
  5. 파일 머리말의 작성자 표기와 문서 머리의 owner 항목은 지움 (사람 이름이 답변에 나가지 않게)
  6. 임베딩 → data/<레포>/chunks.jsonl, embeddings.bin, meta.json
     - 배치마다 이어 쓰므로 중간에 멈춰도 다시 실행하면 멈춘 곳부터 이어감
     - 새 인덱스가 완성될 때까지 이전 인덱스는 그대로 쓰임

봇 / CLI
  질문 → 범위 표현은 필터로만 쓰고 검색어에서는 뺌
         ("안드로이드"·"iOS" → 레포, "웹뷰"·"웹사이트" 등 → front-service 패키지)
       → 벡터 검색 + BM25 키워드 검색 → 순위 합산(RRF) → 상위 12개 근거
         (여러 레포를 함께 찾을 때는 18개. 두 플랫폼을 함께 물으면 플랫폼마다 9개씩)
       → 근거가 import·참조하는 타입/데이터 상수 정의를 같은 레포 안에서 최대 6개 더 붙임 (여러 근거가 함께 참조하는 것 우선)
       → LLM이 근거만으로 답변 → 레포별 커밋 SHA 고정 GitHub 링크를 출처로 붙임
```

검색 DB는 없다. 청크 약 1만 8천 개라 봇이 시작할 때 파일을 메모리에 올려 전부 비교한다.

## Mac에서 실행

```bash
# 1) Ollama (Docker 밖에서 실행: Docker는 Mac GPU를 못 씀)
brew install ollama
ollama serve                       # 다른 터미널에서 계속 실행
ollama pull qwen3-embedding:4b     # 임베딩 2.5GB
ollama pull qwen3.5:35b            # 답변 LLM 22GB

# 2) 인덱싱 + 터미널에서 질문
npm install
npm run index                      # 세 레포 전부. 레포 경로 기본값: ../front-service, ../mobile-android, ../mobile-ios
npm run index -- mobile-android    # 한 레포만 다시 만들 때
npm run ask -- "웹뷰의 주문 상태는 뭐뭐 있어?"
SEARCH_ONLY=1 npm run ask -- "..."  # LLM 없이 검색 결과만 확인

# 3) 슬랙 봇
cp .env.example .env               # 토큰 채우기
npm run bot
```

Docker로 띄울 때(Ollama는 위처럼 Mac에서 실행 중이어야 함):

```bash
git -C ../front-service fetch      # 컨테이너는 저장소를 읽기 전용으로 마운트해 fetch를 못 하므로 먼저 호스트에서
git -C ../mobile-android fetch
git -C ../mobile-ios fetch
docker compose run --rm indexer    # 인덱싱
docker compose up -d bot           # 봇
```

레포 경로와 인덱싱할 커밋은 환경 변수로 바꾼다.

| 레포 | 경로 | 커밋 (브랜치나 SHA) |
|---|---|---|
| front-service | `REPO_PATH` | `INDEX_REF` (기본 `origin/main`) |
| mobile-android | `ANDROID_REPO_PATH` | `ANDROID_INDEX_REF` (기본 `origin/develop`) |
| mobile-ios | `IOS_REPO_PATH` | `IOS_INDEX_REF` (기본 `origin/develop`) |

## 응답 속도 (M4 Pro 48GB 기준)

- 새 질문: 첫 글자 7~10초, 전체 12~16초. 슬랙에는 답변이 만들어지는 대로 1.5초마다 갱신된다.
- 범위를 정하지 않아 여러 레포를 함께 찾는 질문은 근거가 12개에서 18개로 늘어 전체 약 40초 걸린다(두 번 잰 값).
- 봇 시작 후 첫 질문은 모델을 메모리에 올리느라 약 35초 걸린다. 이후로는 두 모델을 계속 메모리에 둔다(`keep_alive: -1`).
- 두 모델이 메모리에 함께 있지 못하면 질문마다 LLM을 다시 올려 30초 이상 느려진다. `ollama ps`에 두 모델이 다 보이는지 확인하고, 안 보이면 메모리를 많이 쓰는 앱(colima VM 등)을 끈다.

## 슬랙 앱 설정

1. api.slack.com/apps 에서 앱 생성
2. **Socket Mode** 켜기 → App-Level Token(`connections:write`) 발급 → `SLACK_APP_TOKEN`
3. **OAuth & Permissions** Bot Token Scopes: `app_mentions:read`, `chat:write`
4. **Event Subscriptions** → Bot events: `app_mention`
5. 워크스페이스에 설치 → Bot User OAuth Token → `SLACK_BOT_TOKEN`
6. 쓸 채널에 봇 초대 후 `@봇 웹뷰의 주문 상태는 뭐뭐 있어?`

## 알려진 한계

- 한글이 전혀 없는 코드는 한국어 질문으로 잘 찾지 못한다. 주석과 화면 문구 없이 영어 이름만 있는 판정 로직이 그렇고, mobile-ios에 많다.
  이런 질문에는 답변이 기획 문서(md)를 따라가므로 실제 코드와 다를 수 있다. 출처에 코드 파일이 있는지 확인한다.
- 코드에서 참조하지 않는 화면 문구(문구 파일에만 있는 것)는 인덱스에 없다.

## 손볼 곳

- `src/search/index.ts`의 `REPO_ALIASES`, `PACKAGE_ALIASES`: 질문 속 표현("안드로이드", "웹뷰" 등)을 검색할 레포·패키지로 바꾸는 규칙
- `src/indexer/repos.ts`: 레포별로 읽을 파일, 제외할 파일, 화면 문구 파일 위치
- `src/answer.ts`의 `SYSTEM`: 답변 형식 규칙
- 코드가 바뀌면 `npm run index`를 다시 실행하고 봇을 재시작 (M4 Pro 기준 front-service 약 40분, mobile-android 약 1시간, mobile-ios 약 1시간 30분)
