/**
 * B 站工具集：读数据、扫码登录、写操作（点赞 / 评论 / 关注）。
 *
 * - `bilibili`：账号信息、视频数据、评论、搜索、热门、UP 主粉丝数。
 * - `bilibili_login`：二维码扫码登录、手动保存 cookie、退出登录。
 * - `bilibili_act`：点赞、取消点赞、关注、取关、发评论。
 *
 * 登录态存放在 credentials 的 `BILI_SESSDATA` 里，保存的是完整 Cookie 头
 *（扫码后会带上 bili_jct，写操作需要它），不写进配置文件。
 * @module @local/dsh-bilibili
 */
import fs from 'node:fs'
import os from 'node:os'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  BiliError,
  comment,
  comments,
  fans,
  follow,
  hot,
  like,
  me,
  normalizeCookie,
  qrCreate,
  qrPoll,
  search,
  video,
} from './lib.js'
import { renderQr } from './qr.js'

const name = 'tool-bilibili'
const inject = ['tools']

/** credentials 里的键名，也是启动环境变量的名字。 */
const CRED_KEY = 'BILI_SESSDATA'

/** 脚本时代的 cookie 位置，仅作兼容读取。 */
const LEGACY_COOKIE_FILE = os.homedir() + '/.dsh/bilibili/cookie.txt'

/** 单次接口调用的最长等待时间。 */
const TIMEOUT_MS = 20000

/** 一次 poll 调用最多等多久（二维码本身有效期 3 分钟）。 */
const QR_WAIT_MS = 90000

/** 尚未完成的扫码会话；插件重载后失效，重新生成即可。 */
let pendingQr = null

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 读取旧的 cookie 文件。
 * @returns 文件内容，读不到时为空串。
 */
function readLegacyCookie() {
  try {
    return fs.readFileSync(LEGACY_COOKIE_FILE, 'utf8').trim()
  } catch {
    return ''
  }
}

/**
 * 按优先级解析当前可用的 cookie：credentials > 环境变量 > 旧文件。
 * @param ctx - 插件上下文，可能带有 credentials 服务。
 * @returns 归一化后的 Cookie 请求头，未配置时为空串。
 */
async function resolveCookie(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(CRED_KEY)
      if (typeof hit?.value === 'string' && hit.value.trim() !== '') return normalizeCookie(hit.value)
    } catch {
      // 凭证服务不可用时继续尝试下一来源。
    }
  }
  const fromEnv = process.env[CRED_KEY]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return normalizeCookie(fromEnv)
  return normalizeCookie(readLegacyCookie())
}

/**
 * 给一次调用套上超时，避免接口挂住整个工具调用。
 * @param signal - 调用方取消信号。
 * @param work - 实际执行的请求。
 * @returns work 的结果。
 */
async function withTimeout(signal, work) {
  let timer
  const deadline = new Promise((_, reject) => {
    const fire = () => reject(new BiliError(`B站接口 ${TIMEOUT_MS / 1000} 秒内没有响应，稍后再试`))
    if (signal?.aborted) return fire()
    timer = setTimeout(fire, TIMEOUT_MS)
    signal?.addEventListener('abort', fire, { once: true })
  })
  try {
    return await Promise.race([work(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把业务错误转成模型能看懂的一句话。
 * @param error - 捕获到的异常。
 * @returns 错误信息。
 */
function describe(error) {
  if (error instanceof BiliError) return error.message
  const cause = error?.cause?.code ?? error?.cause?.message
  return `请求 B站 失败：${cause ?? error?.message ?? String(error)}`
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/**
 * 保存登录态：写 credentials，并清理旧的明文文件。
 * @param ctx - 插件上下文。
 * @param cookie - 完整 Cookie 头。
 * @returns 账号信息文本。
 */
async function saveLogin(ctx, cookie) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined) throw new BiliError('当前 profile 没有 credentials 服务，无法保存登录态')
  const account = await me(cookie)
  await credentials.set(CRED_KEY, cookie)
  try {
    fs.rmSync(LEGACY_COOKIE_FILE)
  } catch {
    // 旧文件本来就不存在时无需处理。
  }
  return account
}

/**
 * 注册三个工具。
 * @param ctx - 插件上下文。
 * @returns 注册完成。
 */
function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'bilibili',
    description:
      '查询 B站（哔哩哔哩）的只读数据：账号信息、视频播放/互动数据、视频评论区、搜索视频、首页热门、UP 主粉丝数。'
      + '看视频「内容」本身不归本工具管，给链接用看视频的技能。'
      + '账号信息和搜索需要先登录（bilibili_login）；其余公开数据不登录也能查。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'me=当前账号; video=视频数据; comments=视频评论; search=搜索视频; hot=首页热门; fans=UP主粉丝数',
      },
      bvid: { type: 'string', description: 'video、comments 用：BV 号、av 号或完整视频链接' },
      keyword: { type: 'string', description: 'search 用：搜索关键词' },
      mid: { type: 'string', description: 'fans 用：UP 主的数字 UID' },
      page: { type: 'integer', description: 'comments、search 用：页码，从 1 开始，默认 1' },
      limit: { type: 'integer', description: 'search、hot 用：返回条数（search 最多 20，hot 最多 50），默认 10/15' },
      sort: { type: 'string', description: 'comments 用：hot=按最热（默认），new=按最新' },
    },
    output: textOutput,
    async execute(args, exec) {
      const cookie = await resolveCookie(ctx)
      const page = Number.isInteger(args.page) && args.page > 0 ? args.page : 1
      try {
        switch (args.action) {
          case 'me':
            return await withTimeout(exec.signal, () => me(cookie))
          case 'video':
            if (!args.bvid) throw new BiliError('video 需要 bvid（BV 号 / av 号 / 链接）')
            return await withTimeout(exec.signal, () => video(cookie, args.bvid))
          case 'comments':
            if (!args.bvid) throw new BiliError('comments 需要 bvid（BV 号 / av 号 / 链接）')
            return await withTimeout(exec.signal, () =>
              comments(cookie, args.bvid, { page, sort: args.sort === 'new' ? 'new' : 'hot' }))
          case 'search':
            if (!args.keyword) throw new BiliError('search 需要 keyword')
            return await withTimeout(exec.signal, () =>
              search(cookie, args.keyword, { page, limit: args.limit ?? 10 }))
          case 'hot':
            return await withTimeout(exec.signal, () => hot(cookie, { limit: args.limit ?? 15 }))
          case 'fans':
            if (!args.mid) throw new BiliError('fans 需要 mid（数字 UID）')
            return await withTimeout(exec.signal, () => fans(args.mid))
          default:
            throw new BiliError(`未知 action「${args.action}」，可用：me、video、comments、search、hot、fans`)
        }
      } catch (error) {
        throw new Error(describe(error))
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bilibili_login',
    description:
      '管理 B站登录态，用二维码扫码登录。'
      + 'action=qr 生成登录二维码图片，交给用户用手机 B站 App 扫；action=poll 轮询扫码结果（扫码确认后保存登录态）；'
      + 'action=cookie 直接保存用户给的 SESSDATA；action=clear 退出登录。'
      + '扫码的完整流程是：qr → 展示图片给用户 → 用户扫码确认 → poll。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'qr=生成二维码; poll=等待并确认扫码结果; cookie=手动保存 SESSDATA; clear=清除登录态',
      },
      sessdata: { type: 'string', description: 'action=cookie 时用：SESSDATA 值或完整 Cookie 头' },
    },
    output: textOutput,
    async execute(args, exec) {
      switch (args.action) {
        case 'qr': {
          try {
            const qr = await withTimeout(exec.signal, () => qrCreate())
            const file = await renderQr(qr.url, 'login')
            pendingQr = { key: qr.key, file, createdAt: Date.now() }
            return [
              '登录二维码已生成。',
              `二维码图片：${file}`,
              '请用手机 B站 App 的「扫一扫」扫描，并在手机上确认登录；二维码 3 分钟内有效。',
              '扫完后调用 bilibili_login action=poll 确认结果。',
            ].join('\n')
          } catch (error) {
            throw new Error(describe(error))
          }
        }
        case 'poll': {
          if (pendingQr === null) throw new Error('还没有待扫的二维码：先用 action=qr 生成')
          const deadline = Date.now() + QR_WAIT_MS
          let state = 'waiting'
          try {
            while (Date.now() < deadline) {
              if (exec.signal?.aborted) throw new BiliError('已取消等待')
              const result = await withTimeout(exec.signal, () => qrPoll(pendingQr.key))
              state = result.state
              if (result.state === 'success') {
                const account = await saveLogin(ctx, result.cookie)
                try {
                  fs.rmSync(pendingQr.file)
                } catch {
                  // 图片已被清理时忽略。
                }
                pendingQr = null
                return `登录成功\n${account}`
              }
              if (result.state === 'expired') {
                pendingQr = null
                throw new BiliError('二维码已过期，请重新用 action=qr 生成')
              }
              await sleep(2000)
            }
          } catch (error) {
            throw new Error(describe(error))
          }
          return state === 'scanned'
            ? '手机上已扫码，但还没点「确认登录」。二维码仍有效，稍后再调用一次 action=poll。'
            : '还没有扫码。二维码仍在有效期内，扫完确认后再调用一次 action=poll。'
        }
        case 'cookie': {
          const raw = String(args.sessdata ?? '').trim()
          if (raw === '') throw new Error('需要 sessdata：请提供 SESSDATA 值（或完整 Cookie 头）')
          const cookie = normalizeCookie(raw)
          try {
            const account = await saveLogin(ctx, cookie)
            return `登录态已保存\n${account}`
          } catch (error) {
            throw new Error(`这份 cookie 用不了：${describe(error)}`)
          }
        }
        case 'clear': {
          const credentials = ctx.get('credentials')
          if (credentials === undefined) throw new Error('当前 profile 没有 credentials 服务，无法清除登录态')
          await credentials.unset(CRED_KEY)
          try {
            fs.rmSync(LEGACY_COOKIE_FILE)
          } catch {
            // 旧文件不存在时无需处理。
          }
          if (pendingQr !== null) {
            try {
              fs.rmSync(pendingQr.file)
            } catch {
              // 图片已被清理时忽略。
            }
            pendingQr = null
          }
          return '已清除 B站登录态'
        }
        default:
          throw new Error(`未知 action「${args.action}」，可用：qr、poll、cookie、clear`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bilibili_act',
    description:
      '对 B站 执行写操作：点赞/取消点赞、关注/取关 UP 主、在视频下发评论。'
      + '这些动作对他人可见且不可默默撤回，只在该用户明确要求时调用；'
      + '需要带 bili_jct 的完整登录态（二维码扫码登录后自然具备）。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'like=点赞; unlike=取消点赞; follow=关注; unfollow=取关; comment=发评论',
      },
      bvid: { type: 'string', description: 'like、unlike、comment 用：BV 号、av 号或视频链接' },
      mid: { type: 'string', description: 'follow、unfollow 用：UP 主的数字 UID' },
      message: { type: 'string', description: 'comment 用：评论正文，不超过 1000 字' },
    },
    output: textOutput,
    async execute(args, exec) {
      const cookie = await resolveCookie(ctx)
      if (cookie === '') throw new Error('还没有登录：先用 bilibili_login 扫码登录')
      try {
        switch (args.action) {
          case 'like':
          case 'unlike':
            if (!args.bvid) throw new BiliError(`${args.action} 需要 bvid（BV 号 / av 号 / 链接）`)
            return await withTimeout(exec.signal, () => like(cookie, args.bvid, args.action === 'like'))
          case 'follow':
          case 'unfollow':
            if (!args.mid) throw new BiliError(`${args.action} 需要 mid（数字 UID）`)
            return await withTimeout(exec.signal, () => follow(cookie, args.mid, args.action === 'follow'))
          case 'comment':
            if (!args.bvid) throw new BiliError('comment 需要 bvid')
            if (!args.message) throw new BiliError('comment 需要 message')
            return await withTimeout(exec.signal, () => comment(cookie, args.bvid, args.message))
          default:
            throw new BiliError(`未知 action「${args.action}」，可用：like、unlike、follow、unfollow、comment`)
        }
      } catch (error) {
        throw new Error(describe(error))
      }
    },
  }))
}

export { apply, inject, name }
