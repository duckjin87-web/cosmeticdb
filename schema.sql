-- 신규처 등록평가 — 공유 저장 DB (Cloudflare D1)
-- 적용: D1 대시보드의 Console 탭에 이 내용을 붙여 넣고 실행
--   또는 npx wrangler d1 execute <DB이름> --remote --file=schema.sql
-- 여러 번 실행해도 안전합니다.

-- 평가 1건 = 1줄. data 에는 사진을 뺀 평가 전체(JSON), 사진은 "r2:<해시>" 로 표시
CREATE TABLE IF NOT EXISTS evaluations (
  id          TEXT PRIMARY KEY,
  company     TEXT,
  visit_date  TEXT,
  data        TEXT NOT NULL,
  updated_at  TEXT NOT NULL,     -- 기기에서 저장한 시각 (ISO)
  updated_by  TEXT,              -- 로그인한 메일
  server_ts   INTEGER NOT NULL,  -- 서버 반영 시각 (동기화 기준)
  deleted_at  INTEGER            -- 휴지통으로 옮긴 시각 (NULL = 사용 중)
);
CREATE INDEX IF NOT EXISTS idx_eval_server_ts ON evaluations(server_ts);

-- 수정 이력 (저장 전 판, 충돌로 밀린 판, 삭제 직전 판)
CREATE TABLE IF NOT EXISTS evaluation_versions (
  vid         INTEGER PRIMARY KEY AUTOINCREMENT,
  eval_id     TEXT NOT NULL,
  data        TEXT NOT NULL,
  updated_at  TEXT,
  updated_by  TEXT,
  saved_ts    INTEGER NOT NULL,
  reason      TEXT               -- save | conflict | delete
);
CREATE INDEX IF NOT EXISTS idx_ver_eval ON evaluation_versions(eval_id, saved_ts);

-- 사진 목록 (파일은 R2 버킷에 <해시> 이름으로 저장)
CREATE TABLE IF NOT EXISTS photos (
  key          TEXT PRIMARY KEY,
  size         INTEGER,
  content_type TEXT,
  created_by   TEXT,
  created_ts   INTEGER
);

-- R2 없이 쓸 때 사진 파일 자체 (한 장 약 1.9MB 이하)
CREATE TABLE IF NOT EXISTS photo_blobs (
  key          TEXT PRIMARY KEY,
  content_type TEXT,
  data         BLOB NOT NULL
);
