import { Capacitor, registerPlugin } from '@capacitor/core'

interface KeepAlivePlugin {
  start(): Promise<void>
  stop(): Promise<void>
}

const KeepAlive = registerPlugin<KeepAlivePlugin>('KeepAlive')

// 引用计数：压缩/摘要等后台 AI 请求可能与主请求重叠，避免先结束者提前停掉前台服务
let activeCount = 0

function available(): boolean {
  return Capacitor.isNativePlatform()
}

export async function startKeepAlive(): Promise<void> {
  if (!available()) return
  activeCount += 1
  if (activeCount > 1) return
  try {
    await KeepAlive.start()
    console.log('[keepalive] 前台服务已启动')
  } catch (e) {
    activeCount = Math.max(0, activeCount - 1)
    console.error('[keepalive] start 失败', e)
  }
}

export async function stopKeepAlive(): Promise<void> {
  if (!available()) return
  activeCount = Math.max(0, activeCount - 1)
  if (activeCount > 0) return
  try {
    await KeepAlive.stop()
    console.log('[keepalive] 前台服务已停止')
  } catch (e) {
    console.error('[keepalive] stop 失败', e)
  }
}
