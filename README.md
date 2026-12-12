# spec-lens

front-service 코드베이스에 대해 슬랙에서 질문하면 코드 근거와 함께 답하는 RAG 봇.
모델은 모두 Ollama로 로컬에서 돌리는 오픈웨이트 모델이라 코드가 외부 API로 나가지 않는다.

## 구조

```
인덱서 (front-service 커밋 하나를 대상으로 실행)
  1. git ls-files로 packages/*/src 의 .ts/.tsx 수집
     (생성된 types/api/*.d.ts, 테스트, 스토리는 제외)
  2. TypeScript AST로 최상위 심볼(enum, type, 함수, 상수 맵…) 단위로 자름. JSDoc 포함
  3. 청크 안의 i18n 키를 ko/translation.json 의 한글 문구로 풀어서 덧붙임
  4. 임베딩 → data/chunks.jsonl, data/embeddings.bin, data/meta.json

봇 / CLI
  질문 → 벡터 검색 + BM25 키워드 검색 → 순위 합산(RRF) → 상위 12개 근거
       → LLM이 근거만으로 답변 → 커밋 SHA 고정 GitHub 링크를 출처로 붙임
```

검색 DB는 없다. 청크 약 5천 개라 봇이 시작할 때 파일을 메모리에 올려 전부 비교한다.

## Mac에서 실행

```bash
# 1) Ollama (Docker 밖에서 실행: Docker는 Mac GPU를 못 씀)
brew install ollama
ollama serve                       # 다른 터미널에서 계속 실행
ollama pull qwen3-embedding:4b     # 임베딩 2.5GB
ollama pull qwen3.5:35b            # 답변 LLM 22GB

# 2) 인덱싱 + 터미널에서 질문
npm install
npm run index                      # REPO_PATH 기본값: ../front-service
npm run ask -- "웹뷰의 주문 상태는 뭐뭐 있어?"
SEARCH_ONLY=1 npm run ask -- "..."  # LLM 없이 검색 결과만 확인

# 3) 슬랙 봇
cp .env.example .env               # 토큰 채우기
npm run bot
```

Docker로 띄울 때(Ollama는 위처럼 Mac에서 실행 중이어야 함):

```bash
docker compose run --rm indexer    # 인덱싱
docker compose up -d bot           # 봇
```

## 응답 속도 (M4 Pro 48GB 기준)

- 새 질문: 첫 글자 7~10초, 전체 12~16초. 슬랙에는 답변이 만들어지는 대로 1.5초마다 갱신된다.
- 봇 시작 후 첫 질문은 모델을 메모리에 올리느라 약 35초 걸린다. 이후로는 두 모델을 계속 메모리에 둔다(`keep_alive: -1`).
- 두 모델이 메모리에 함께 있지 못하면 질문마다 LLM을 다시 올려 30초 이상 느려진다. `ollama ps`에 두 모델이 다 보이는지 확인하고, 안 보이면 메모리를 많이 쓰는 앱(colima VM 등)을 끈다.

## 슬랙 앱 설정

1. api.slack.com/apps 에서 앱 생성
2. **Socket Mode** 켜기 → App-Level Token(`connections:write`) 발급 → `SLACK_APP_TOKEN`
3. **OAuth & Permissions** Bot Token Scopes: `app_mentions:read`, `chat:write`
4. **Event Subscriptions** → Bot events: `app_mention`
5. 워크스페이스에 설치 → Bot User OAuth Token → `SLACK_BOT_TOKEN`
6. 쓸 채널에 봇 초대 후 `@봇 웹뷰의 주문 상태는 뭐뭐 있어?`

## 손볼 곳

- `src/search/index.ts`의 `PACKAGE_ALIASES`: 질문 속 표현("웹뷰", "웹사이트" 등)을 검색할 패키지로 바꾸는 규칙
- `src/answer.ts`의 `SYSTEM`: 답변 형식 규칙
- 코드가 바뀌면 `npm run index`를 다시 실행하고 봇을 재시작
