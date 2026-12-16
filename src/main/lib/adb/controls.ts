import { IpcSetBrightness, IpcSetLandscape, IpcTrimCaches } from 'common/types'
import { handleEvent } from 'share/main/lib/util'
import { shell, shellChecked } from './base'

/** pm trim-caches 只清系统认定的缓存文件，不会像 pm clear 一样删除账号和应用数据。 */
const trimCaches: IpcTrimCaches = async (deviceId) => {
  await shellChecked(deviceId, 'pm trim-caches 1099511627776', 30000)
}

const setLandscape: IpcSetLandscape = async (deviceId) => {
  const size = await shell(deviceId, 'wm size')
  const matches = [...String(size).matchAll(/(\d+)x(\d+)/g)]
  const last = matches[matches.length - 1]
  // 电视盒/平板天然横屏，锁 0°；手机天然竖屏，锁 90°。
  const rotation = last && Number(last[1]) < Number(last[2]) ? 1 : 0
  await shellChecked(
    deviceId,
    `settings put system accelerometer_rotation 0 && settings put system user_rotation ${rotation}`,
  )
}

const setBrightness: IpcSetBrightness = async (deviceId, percent) => {
  const normalized = Math.max(0, Math.min(100, Number(percent) || 0))
  const brightness = Math.round((normalized * 255) / 100)
  await shellChecked(
    deviceId,
    `settings put system screen_brightness_mode 0 && settings put system screen_brightness ${brightness}`,
  )
}

export function init() {
  handleEvent('trimCaches', trimCaches)
  handleEvent('setLandscape', setLandscape)
  handleEvent('setBrightness', setBrightness)
}
