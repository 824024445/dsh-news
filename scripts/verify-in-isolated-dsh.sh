#!/usr/bin/env bash
# 在隔离的 DSH 实例里验证插件: 启动 → 等待激活 → 检查 entry 状态 → 实测路由 → 退出
# 不触碰用户的 ~/.dsh/profiles/desktop, 也不影响正在运行的 DSH App。
set -uo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-18911}"
HOMEDIR="$(mktemp -d /tmp/dsh-verify-XXXXXX)"
PROFILE="$HOMEDIR/profiles/verify"
TRACE="$PLUGIN_DIR/verify-trace.log"

cleanup() {
  [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null
  rm -rf "$HOMEDIR"
}
trap cleanup EXIT

mkdir -p "$PROFILE/node_modules/@wangduo13"
ln -sfn "$PLUGIN_DIR" "$PROFILE/node_modules/@wangduo829/dsh-news"
cat > "$PROFILE/package.json" <<EOF
{
  "name": "dsh-profile-verify",
  "private": true,
  "dependencies": { "@wangduo829/dsh-news": "link:$PLUGIN_DIR" },
  "dsh": { "profile": { "bundles": [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@wangduo829/dsh-news"
  ] } }
}
EOF
echo '[]' > "$PROFILE/cordis.patch.yml"

echo "== 启动隔离实例 (port $PORT) =="
: > "$TRACE"
DSH_NEWS_TRACE="$TRACE" DSH_HOME="$HOMEDIR" dsh --profile verify --no-open --port "$PORT" \
  > "$HOMEDIR/web.out" 2> "$HOMEDIR/web.err" &
PID=$!

URL=""
for _ in $(seq 1 60); do
  URL=$(grep -o 'http://127\.0\.0\.1:[0-9]*/?token=[A-Za-z0-9_-]*' "$HOMEDIR/web.out" 2>/dev/null | head -1)
  [ -n "$URL" ] && break
  sleep 1
done

if [ -z "$URL" ]; then
  echo "✗ 启动失败:"
  sed -n '1,25p' "$HOMEDIR/web.err"
  exit 1
fi
TOKEN="${URL##*token=}"
BASE="${URL%%/?token=*}"
echo "✓ 启动成功 $BASE"

# 等插件 apply 走完
for _ in $(seq 1 20); do
  [ -s "$TRACE" ] && break
  sleep 0.5
done
echo "--- 插件埋点 ---"
cat "$TRACE" 2>/dev/null || echo "(无埋点输出)"

fail=0
echo "--- 路由实测 ---"
for path in "/api/news/sources" "/api/news/items?limit=1" "/api/news/digests"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -H "Authorization: Bearer $TOKEN" "$BASE$path")
  echo "  $path -> HTTP $code"
  [ "$code" = "200" ] || fail=1
done

if grep -q "exit" "$TRACE" 2>/dev/null; then
  echo "✓ apply 正常进入并返回"
else
  echo "✗ apply 未正常返回"
  fail=1
fi

if [ "$fail" = "0" ]; then echo "== 全部通过 =="; else echo "== 有失败项 =="; fi
exit "$fail"
