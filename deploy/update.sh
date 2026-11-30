#!/usr/bin/env bash
#
# yhagent-server 版本更新脚本（在 Linux 服务器上以 root 手工执行）
#
# 用法：
#   tar -xzf yhagent-deploy-linux-amd64.tar.gz
#   cd yhagent-deploy
#   sudo bash update.sh
#
# 行为：
#   - 只替换二进制；/opt/yhagent/.env 与 data/（补充知识库）原样保留
#   - 旧版本先备份到 /opt/yhagent/releases/，新版本启动失败自动回滚
set -euo pipefail

NAME="yhagent"
APP_DIR="/opt/${NAME}"
CUR_BIN="${APP_DIR}/yhagent-server"
SERVICE_FILE="/etc/systemd/system/${NAME}.service"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NEW_BIN="${SCRIPT_DIR}/yhagent-server"
TS="$(date +%Y%m%d-%H%M%S)"
BAK_BIN="${APP_DIR}/releases/yhagent-server-${TS}"

log()  { printf '\033[1;32m[update]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }
info() { printf '\033[1;36m[info]\033[0m %s\n' "$*"; }

# sync_caddy Caddy 反代片段同步（装有 Caddy 且包内带 Caddyfile 时）：
#   - 片段从未装过 → 安装 + 主配置幂等补 import（补装 Caddy 后重跑脚本即挂载）
#   - 内容有变化   → 覆盖后 validate + reload；没变不折腾
#   - 校验失败     → 保持旧配置并警告（主服务不受影响）
sync_caddy() {
    local frag="/etc/caddy/conf.d/yhagent.caddy"
    command -v caddy >/dev/null 2>&1 || return 0
    [ -f "${SCRIPT_DIR}/Caddyfile" ] || return 0
    if [ ! -f "$frag" ]; then
        mkdir -p /etc/caddy/conf.d
        install -m 0644 "${SCRIPT_DIR}/Caddyfile" "$frag"
        if ! grep -qE '^[[:space:]]*import[[:space:]]+conf\.d/' /etc/caddy/Caddyfile 2>/dev/null; then
            printf '\n# 站点片段（install.sh / update.sh 维护）\nimport conf.d/*.caddy\n' >> /etc/caddy/Caddyfile
        fi
        log "已安装 Caddy 反代片段 ${frag}"
    elif cmp -s "${SCRIPT_DIR}/Caddyfile" "$frag"; then
        return 0
    else
        install -m 0644 "${SCRIPT_DIR}/Caddyfile" "$frag"
        log "Caddy 反代片段有变化，已更新 ${frag}"
    fi
    if caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
        systemctl reload caddy 2>/dev/null || systemctl start caddy
        info "Caddy 已重载：https://yhagent.club"
    else
        warn "Caddy 配置校验失败，反代保持旧配置：journalctl -u caddy -n 20"
    fi
}

[ "$(id -u)" -eq 0 ] || die "请用 root 执行：sudo bash update.sh"
[ -f "$NEW_BIN" ] || die "找不到新二进制 ${NEW_BIN}，请先解压新部署包并进入 yhagent-deploy 目录"
[ -f "$CUR_BIN" ] || die "当前未安装 ${CUR_BIN}，首次部署请改用：sudo bash install.sh"
[ -f "$SERVICE_FILE" ] || die "未找到 ${SERVICE_FILE}，首次部署请改用：sudo bash install.sh"
command -v curl >/dev/null 2>&1 || die '部署健康检查需要 curl'
source "${SCRIPT_DIR}/healthcheck.sh"
health_url="$(yhagent_health_url "${APP_DIR}/.env")"

# ---- 1. 校验新产物是 Linux ELF ----
ELF_MAGIC="$(printf '\177ELF')"
if ! head -c 4 "$NEW_BIN" | LC_ALL=C grep -qF -- "$ELF_MAGIC" 2>/dev/null; then
    die "${NEW_BIN} 不是 Linux 可执行文件，请勿上传 Windows 产物。"
fi

# ---- 2. 展示版本差异（文件大小/校验和） ----
log "当前版本：$(stat -c '%s 字节  %y' "$CUR_BIN" 2>/dev/null || stat -f '%z 字节' "$CUR_BIN")"
log "新版本：  $(stat -c '%s 字节  %y' "$NEW_BIN" 2>/dev/null || stat -f '%z 字节' "$NEW_BIN")"
OLD_SUM="$(sha256sum "$CUR_BIN" | awk '{print $1}')"
NEW_SUM="$(sha256sum "$NEW_BIN" | awk '{print $1}')"
if [ "$OLD_SUM" = "$NEW_SUM" ]; then
    # 二进制没变也允许重跑：常见于补装 Caddy 后重挂反代片段（只同步，不动服务）
    warn "新旧二进制 SHA256 相同，跳过二进制更新，仅同步 Caddy 反代片段（${NEW_SUM:0:16}...）"
    sync_caddy
    exit 0
fi

# ---- 3. 备份当前版本 ----
mkdir -p "${APP_DIR}/releases"
cp -a "$CUR_BIN" "$BAK_BIN"
log "已备份旧版本到 ${BAK_BIN}"

backup_dir="${BAK_BIN}.files"
mkdir -m 0700 "$backup_dir"
sources=("${SCRIPT_DIR}/yhagent-mcp" "${SCRIPT_DIR}/data/index.gob" "${SCRIPT_DIR}/data/compat/gunparts.json" "${SCRIPT_DIR}/yhagent.service")
targets=("${APP_DIR}/yhagent-mcp" "${APP_DIR}/data/index.gob" "${APP_DIR}/data/compat/gunparts.json" "$SERVICE_FILE")
modes=(0755 0644 0644 0644)
changed=()
for i in "${!sources[@]}"; do
    if [[ -f ${sources[$i]} ]] && ! cmp -s "${sources[$i]}" "${targets[$i]}"; then
        changed+=("$i")
        if [[ -f ${targets[$i]} ]]; then cp -a "${targets[$i]}" "$backup_dir/$i"; fi
    fi
done

apply_update() {
    install -m 0755 "$NEW_BIN" "$CUR_BIN" || return 1
    local i
    for i in "${changed[@]}"; do
        mkdir -p "$(dirname "${targets[$i]}")" || return 1
        install -m "${modes[$i]}" "${sources[$i]}" "${targets[$i]}" || return 1
    done
    systemctl daemon-reload
}

restore_update() {
    install -m 0755 "$BAK_BIN" "$CUR_BIN" || return 1
    local i
    for i in "${changed[@]}"; do
        if [[ -f $backup_dir/$i ]]; then
            cp -a "$backup_dir/$i" "${targets[$i]}" || return 1
        else
            rm -f -- "${targets[$i]}" || return 1
        fi
    done
    systemctl daemon-reload
}

log "应用更新并重启服务"
# ---- 5. 健康检查，失败自动回滚 ----
if apply_update && systemctl restart "$NAME" && yhagent_wait_http "$health_url" && systemctl is-active --quiet "$NAME"; then
    log "更新成功，服务运行中"
    echo
    journalctl -u "$NAME" -n 15 --no-pager || true
    echo
    log "如需手工回滚："
    echo "  sudo install -m 0755 ${BAK_BIN} ${CUR_BIN} && sudo systemctl restart ${NAME}"
    # 只保留最近 5 个历史版本
    # shellcheck disable=SC2012
    find "${APP_DIR}/releases" -maxdepth 1 -type f -name 'yhagent-server-*' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2- | tail -n +6 | while IFS= read -r old; do
        rm -f "$old"
        if [[ -d $old.files ]]; then rm -f -- "$old.files/0" "$old.files/1" "$old.files/2" "$old.files/3"; rmdir -- "$old.files"; fi
        warn "已清理过期备份：$old"
    done

    # ---- 6. Caddy 反代片段同步（未装 Caddy 时静默跳过） ----
    sync_caddy
    exit 0
fi

warn "新版本启动失败，自动回滚到 ${BAK_BIN}"
if restore_update && systemctl restart "$NAME" && yhagent_wait_http "$health_url" healthz && systemctl is-active --quiet "$NAME"; then
    warn "已回滚到旧版本，服务恢复正常。新版本仍保留在 ${NEW_BIN}"
else
    journalctl -u "$NAME" -n 40 --no-pager || true
    die "自动回滚未完成，请查看日志：journalctl -u ${NAME} -n 80 --no-pager"
fi
journalctl -u "$NAME" -n 40 --no-pager || true
die "更新失败，已回滚。"
