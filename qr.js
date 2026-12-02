/**
 * 把登录链接渲染成二维码 PNG，供模型展示给用户扫码。
 * @module dsh-bilibili/qr
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'

/**
 * 生成二维码图片并写到临时目录。
 * @param text - 二维码内容（B站扫码链接）。
 * @param label - 文件名里的用途标记。
 * @returns 图片绝对路径。
 */
export async function renderQr(text, label = 'login') {
  const buffer = await QRCode.toBuffer(text, {
    type: 'png',
    width: 420,
    margin: 2,
    errorCorrectionLevel: 'M',
  })
  const file = path.join(os.tmpdir(), `dsh-bili-${label}-${Date.now()}.png`)
  await fs.promises.writeFile(file, buffer)
  return file
}
