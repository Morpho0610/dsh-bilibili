# Bilibili Tools

让 DSH 里的模型直接操作 B站：查数据、扫码登录、点赞/评论/关注。

包名 **@local/dsh-bilibili**，Host-only bundle，无客户端代码。

## 目录结构

```
/opt/dsh-plugins/dsh-bilibili/
├── package.json          # 包清单（dsh.bundle.patch + qrcode 依赖）
├── cordis.patch.yml      # bundle patch：插入插件行
├── index.js              # 三个工具：bilibili / bilibili_login / bilibili_act
├── lib.js                # B站接口客户端：查询、WBI 签名、二维码、写操作
├── qr.js                 # 登录链接 → 二维码 PNG
├── locale/
│   ├── en.json
│   └── zh.json
├── icon.svg
└── docs/
    └── DETAIL.md         # 插件详情页文档
```

## 工具

| 工具 | 动作 |
|---|---|
| `bilibili` | `me` / `video` / `comments` / `search` / `hot` / `fans` |
| `bilibili_login` | `qr` / `poll` / `cookie` / `clear` |
| `bilibili_act` | `like` / `unlike` / `follow` / `unfollow` / `comment` |

## 扫码登录

1. `bilibili_login action=qr` 生成二维码图片（PNG 落在系统临时目录）；
2. 用手机 B站 App「扫一扫」扫描并在手机上确认；
3. `bilibili_login action=poll` 轮询结果，成功后保存**完整 cookie**（含 `bili_jct`）。

登录态存在 credentials 的 `BILI_SESSDATA`，不写配置文件。只有 `SESSDATA` 的旧 cookie 能读数据，但写操作会失败——点赞/评论/关注需要 `bili_jct`。

## 安装

```bash
# 在 DSH 的 Web/Desktop 里：Plugins → Add plugin → 选这个目录
# 或由 agent 调用 plugin_manager install_bundle，target 指向该绝对路径
```

安装位置放 `/opt/dsh-plugins/dsh-bilibili`，不要放进 workspace——插件是 DSH 级服务，跨会话常驻。

依赖：`qrcode`（生成登录二维码）。安装后在该目录执行一次 `npm install`（插件目录为 link 安装，profile 不会代装依赖）。


## 兼容性

需要 DeepSeek Harness ≥ **0.2.2-rc.5**。已在 `package.json` 的 `engines.dsh` 声明，装到别的机器上时由 `plugin_manager` 自动校验，版本不满足会直接拦下，不必人工核对版本。
## 限制

- 只读接口不需要登录；搜索已强制要求登录。
- 不投稿、不发弹幕、不删评论、不私信。
- 写操作真实改变账号状态且对他人可见，只在用户明确要求时调用。
- 扫码会话存在插件内存里，DSH 重启后需重新扫码。

## License

MIT
