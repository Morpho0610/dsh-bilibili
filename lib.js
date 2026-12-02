/**
 * B 站只读接口客户端：请求、WBI 签名、结果格式化。
 *
 * 只做读操作（账号信息、视频、评论、搜索、热门、粉丝数），不写账号数据。
 * cookie 由调用方传入，本模块不负责持久化。
 * @module dsh-bilibili/lib
 */
import crypto from 'node:crypto'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const API = 'https://api.bilibili.com'

/** WBI 混淆表，B 站前端固定用它打乱 img_key/sub_key。 */
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12,
  38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
]

/** 密钥每天轮换，缓存一小时足够。 */
let wbiCache = null

/** B 站接口返回非 0 的业务错误。 */
export class BiliError extends Error {}

/**
 * 统一 cookie 形态：既接受完整 Cookie 头，也接受只粘 SESSDATA 值的情况。
 * @param raw - 用户提供的 cookie 或 SESSDATA 值。
 * @returns Cookie 请求头字符串；空输入返回空串。
 */
export function normalizeCookie(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  return /^[a-z0-9_]+=/i.test(text) ? text : `SESSDATA=${text}`
}

/**
 * 请求一个 B 站接口并解包 data 字段。
 * @param url - 完整接口地址。
 * @param cookie - Cookie 请求头，可空。
 * @param options.allowCodes - 允许通过的业务码（例如未登录时的 nav）。
 * @returns 解包后的 data。
 * @throws {BiliError} 业务码非 0 或返回非 JSON（常见于 412 风控页）。
 */
function headers(cookie, extra = {}) {
  return {
    'User-Agent': UA,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    ...(cookie ? { Cookie: cookie } : {}),
    ...extra,
  }
}

async function request(url, cookie, { allowCodes = [] } = {}) {
  const res = await fetch(url, { headers: headers(cookie) })
  const type = res.headers.get('content-type') || ''
  if (!type.includes('json')) {
    throw new BiliError(`B站返回了非 JSON 响应（HTTP ${res.status}），通常是触发风控，稍后再试或换网络`)
  }
  const json = await res.json()
  if (json.code !== 0 && !allowCodes.includes(json.code)) {
    throw new BiliError(`B站接口错误 ${json.code}: ${json.message || '未知错误'}`)
  }
  return json.data
}

/**
 * 获取当日 WBI 签名密钥（未登录也能拿到）。
 * @returns 32 位 mixin key。
 */
async function mixinKey() {
  if (wbiCache && Date.now() < wbiCache.expire) return wbiCache.key
  const data = await request(`${API}/x/web-interface/nav`, '', { allowCodes: [-101] })
  const pick = (u) => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'))
  const raw = pick(data.wbi_img.img_url) + pick(data.wbi_img.sub_url)
  const key = MIXIN_TAB.map((i) => raw[i]).join('').slice(0, 32)
  wbiCache = { key, expire: Date.now() + 3600_000 }
  return key
}

/**
 * 给需要签名的接口拼上 wts 与 w_rid。
 * @param base - 接口地址。
 * @param params - 业务参数。
 * @returns 带签名的完整 URL。
 */
async function signedUrl(base, params = {}) {
  const key = await mixinKey()
  const all = { ...params, wts: Math.floor(Date.now() / 1000) }
  const query = Object.keys(all)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  const w_rid = crypto.createHash('md5').update(query + key).digest('hex')
  return `${base}?${query}&w_rid=${w_rid}`
}

const num = (v) => Number(v ?? 0).toLocaleString('en-US')

/**
 * 把 BV 号、av 号或视频链接统一解析成 aid 与视频详情。
 * @param cookie - Cookie 请求头。
 * @param input - 视频标识。
 * @returns 视频详情对象。
 */
export async function resolveVideo(cookie, input) {
  const s = String(input ?? '').trim()
  const bv = s.match(/BV[0-9A-Za-z]+/)
  const av = s.match(/av(\d+)/i)
  if (!bv && !av) throw new BiliError('看不出视频号，请给 BV 号、av 号或视频链接')
  const query = bv ? `bvid=${bv[0]}` : `aid=${av[1]}`
  return request(`${API}/x/web-interface/view?${query}`, cookie)
}

/**
 * 查询登录账号信息。
 * @param cookie - Cookie 请求头。
 * @returns 账号信息文本。
 */
export async function me(cookie) {
  if (cookie === '') throw new BiliError('还没有登录：请先用 bilibili_login 保存 B站 cookie（SESSDATA）')
  const nav = await request(`${API}/x/web-interface/nav`, cookie)
  if (!nav.isLogin) throw new BiliError('cookie 无效或已过期，请重新获取 SESSDATA 并保存')
  const rel = await request(`${API}/x/relation/stat?vmid=${nav.mid}`, cookie)
  return [
    `账号: ${nav.uname} (UID ${nav.mid})  Lv${nav.level_info?.current_level ?? '-'}`,
    `硬币 ${num(nav.money)} · 粉丝 ${num(rel.follower)} · 关注 ${num(rel.following)}`,
    `会员: ${nav.vipStatus === 1 ? '大会员' : '普通'}  签名: ${nav.sign || '-'}`,
  ].join('\n')
}

/**
 * 视频基础数据。
 * @param cookie - Cookie 请求头。
 * @param input - 视频标识。
 * @returns 视频信息文本。
 */
export async function video(cookie, input) {
  const d = await resolveVideo(cookie, input)
  const st = d.stat
  const minutes = Math.floor(d.duration / 60)
  const seconds = String(d.duration % 60).padStart(2, '0')
  return [
    `${d.title}`,
    `UP: ${d.owner.name}  |  ${d.tname || d.tname_v2 || '未分类'}  |  时长 ${minutes}:${seconds}`,
    `发布: ${new Date(d.pubdate * 1000).toLocaleString('zh-CN')}  |  ${d.bvid}  |  aid ${d.aid}`,
    `播放 ${num(st.view)} · 弹幕 ${num(st.danmaku)} · 点赞 ${num(st.like)} · 投币 ${num(st.coin)} · 收藏 ${num(st.favorite)} · 评论 ${num(st.reply)} · 分享 ${num(st.share)}`,
    `简介: ${(d.desc || '-').replace(/\n/g, ' ').slice(0, 160)}`,
  ].join('\n')
}

/**
 * 视频评论（顶层楼 + 每条楼中楼前两条）。
 * @param cookie - Cookie 请求头。
 * @param input - 视频标识。
 * @param options.page - 页码，从 1 开始。
 * @param options.sort - `hot` 按热度，`new` 按时间。
 * @returns 评论文本。
 */
export async function comments(cookie, input, { page = 1, sort = 'hot' } = {}) {
  const v = await resolveVideo(cookie, input)
  const order = sort === 'new' ? 0 : 1
  const data = await request(
    `${API}/x/v2/reply?type=1&oid=${v.aid}&pn=${page}&ps=20&sort=${order}`,
    cookie,
  )
  const lines = [`《${v.title}》 评论 ${num(v.stat.reply)} 条 · 第 ${page} 页（${sort === 'new' ? '最新' : '最热'}）`]
  const replies = data.replies || []
  if (replies.length === 0) lines.push('这页没有评论了')
  for (const r of replies) {
    lines.push('')
    lines.push(`[赞 ${num(r.like)}] ${r.member.uname}: ${(r.content?.message || '').replace(/\n/g, ' ').slice(0, 160)}`)
    for (const s of (r.replies || []).slice(0, 2)) {
      lines.push(`   └ ${s.member.uname}: ${(s.content?.message || '').replace(/\n/g, ' ').slice(0, 100)}`)
    }
  }
  return lines.join('\n')
}

/**
 * 搜索视频（该接口已强制要求登录态）。
 * @param cookie - Cookie 请求头。
 * @param keyword - 关键词。
 * @param options.page - 页码。
 * @param options.limit - 返回条数，1-20。
 * @returns 搜索结果文本。
 */
export async function search(cookie, keyword, { page = 1, limit = 10 } = {}) {
  const kw = String(keyword ?? '').trim()
  if (kw === '') throw new BiliError('搜索需要关键词')
  if (cookie === '') throw new BiliError('B站搜索接口现在要求登录，请先用 bilibili_login 保存 cookie')
  const url = await signedUrl(`${API}/x/web-interface/wbi/search/type`, { search_type: 'video', keyword: kw, page })
  const data = await request(url, cookie)
  const lines = [`搜索「${kw}」 结果 ${num(data.numResults)} 条 · 第 ${page} 页`]
  const items = (data.result || []).slice(0, Math.min(limit, 20))
  if (items.length === 0) lines.push('没有结果')
  for (const v of items) {
    lines.push(`- ${String(v.title).replace(/<[^>]+>/g, '')}  |  UP ${v.author}  |  播放 ${num(v.play)}  |  ${v.bvid}`)
  }
  return lines.join('\n')
}

/**
 * 首页热门视频。
 * @param cookie - Cookie 请求头。
 * @param options.limit - 返回条数，1-50。
 * @returns 热门列表文本。
 */
export async function hot(cookie, { limit = 15 } = {}) {
  const data = await request(`${API}/x/web-interface/popular?pn=1&ps=${Math.min(limit, 50)}`, cookie)
  return data.list
    .slice(0, limit)
    .map((v) => `- ${v.title}  |  UP ${v.owner.name}  |  播放 ${num(v.stat.view)}  |  ${v.bvid}`)
    .join('\n')
}

/**
 * 指定用户的粉丝与关注数（公开数据，无需登录）。
 * @param mid - 用户 UID。
 * @returns 一行摘要。
 */
export async function fans(mid) {
  const uid = String(mid ?? '').trim()
  if (!/^\d+$/.test(uid)) throw new BiliError('请给数字 UID，例如 fans 2')
  const [rel, card] = await Promise.all([
    request(`${API}/x/relation/stat?vmid=${uid}`, ''),
    request(`${API}/x/web-interface/card?mid=${uid}`, '').catch(() => null),
  ])
  return `${card?.card?.name || uid}: 粉丝 ${num(rel.follower)} · 关注 ${num(rel.following)}`
}

/**
 * 发起表单 POST 请求并解包 data。
 * @param url - 接口地址。
 * @param cookie - Cookie 请求头（写操作要求带 bili_jct）。
 * @param params - 表单字段。
 * @returns 解包后的 data。
 * @throws {BiliError} 业务码非 0 或返回非 JSON。
 */
async function postForm(url, cookie, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: headers(cookie, { 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: new URLSearchParams(params).toString(),
  })
  const type = res.headers.get('content-type') || ''
  if (!type.includes('json')) {
    throw new BiliError(`B站返回了非 JSON 响应（HTTP ${res.status}），可能触发风控，稍后再试`)
  }
  const json = await res.json()
  if (json.code !== 0) {
    throw new BiliError(`B站拒绝了这次操作 ${json.code}: ${json.message || '未知错误'}`)
  }
  return json.data
}

/**
 * 从 cookie 里取出 csrf token（bili_jct），写操作必带。
 * @param cookie - Cookie 请求头。
 * @returns token 原值。
 * @throws {BiliError} cookie 里没有 bili_jct 时。
 */
export function csrf(cookie) {
  const match = /(?:^|;\s*)bili_jct=([^;]+)/.exec(cookie || '')
  if (!match) throw new BiliError('当前登录态没有 bili_jct，无法点赞/评论/关注；请用二维码重新登录一次')
  return match[1]
}

/**
 * 申请一个登录二维码。
 * @returns 二维码内容 url 与轮询用的 key。
 */
export async function qrCreate() {
  const data = await request('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', '')
  return { url: data.url, key: data.qrcode_key }
}

/**
 * 轮询二维码扫码状态。
 * @param key - qrcode_key。
 * @returns state 为 success / scanned / expired / waiting；success 时带完整 cookie。
 */
export async function qrPoll(key) {
  const res = await fetch(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
    { headers: headers('') },
  )
  const json = await res.json()
  const status = json?.data?.code
  if (status === 0) {
    const cookies = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).filter(Boolean)
    if (cookies.length === 0) throw new BiliError('扫码成功但没有拿到 cookie，请重试')
    return { state: 'success', cookie: cookies.join('; ') }
  }
  if (status === 86038) return { state: 'expired' }
  if (status === 86090) return { state: 'scanned' }
  return { state: 'waiting' }
}

/**
 * 给视频点赞或取消点赞。
 * @param cookie - 登录 cookie。
 * @param input - 视频标识。
 * @param on - true 点赞，false 取消。
 * @returns 结果描述。
 */
export async function like(cookie, input, on = true) {
  const token = csrf(cookie)
  const v = await resolveVideo(cookie, input)
  await postForm(`${API}/x/web-interface/archive/like`, cookie, { bvid: v.bvid, like: on ? 1 : 0, csrf: token })
  return `${on ? '已点赞' : '已取消点赞'}《${v.title}》`
}

/**
 * 关注或取关一个 UP 主。
 * @param cookie - 登录 cookie。
 * @param mid - UP 主的 UID。
 * @param on - true 关注，false 取关。
 * @returns 结果描述。
 */
export async function follow(cookie, mid, on = true) {
  const uid = String(mid ?? '').trim()
  if (!/^\d+$/.test(uid)) throw new BiliError('关注需要数字 UID')
  const token = csrf(cookie)
  await postForm(`${API}/x/relation/modify`, cookie, { fid: uid, act: on ? 1 : 2, re_src: 11, csrf: token })
  const card = await request(`${API}/x/web-interface/card?mid=${uid}`, cookie).catch(() => null)
  return `${on ? '已关注' : '已取关'} ${card?.card?.name || 'UID ' + uid}`
}

/**
 * 在视频下发表评论。
 * @param cookie - 登录 cookie。
 * @param input - 视频标识。
 * @param message - 评论正文。
 * @returns 结果描述，含评论 id。
 */
export async function comment(cookie, input, message) {
  const text = String(message ?? '').trim()
  if (text === '') throw new BiliError('评论内容不能为空')
  if (text.length > 1000) throw new BiliError('评论太长，B站上限 1000 字')
  const token = csrf(cookie)
  const v = await resolveVideo(cookie, input)
  const data = await postForm(`${API}/x/v2/reply/add`, cookie, {
    oid: v.aid,
    type: 1,
    message: text,
    plat: 1,
    csrf: token,
  })
  return `评论已发到《${v.title}》${data?.rpid ? `（rpid ${data.rpid}）` : ''}`
}
