import { createPortal } from 'react-dom'
import LunaModal from 'luna-modal/react'
import { t } from 'common/util'
import { Row, Number } from 'share/renderer/components/setting'
import { useEffect, useRef, useState } from 'react'
import store from '../../store'
import { IModalProps } from 'share/common/types'
import { notify } from 'share/renderer/lib/util'

interface IProps extends IModalProps {
  initialValue: number
}

/** 设备亮度：0-100%，底层换算为 Android 的 0-255 亮度值。 */
export default function BrightnessModal(props: IProps) {
  const [value, setValue] = useState(props.initialValue)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<{ deviceId: string; value: number } | null>(null)

  useEffect(() => {
    setValue(props.initialValue)
  }, [props.initialValue])

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
      if (pending.current) {
        main
          .setBrightness(pending.current.deviceId, pending.current.value)
          .catch(() => undefined)
      }
    },
    [],
  )

  function onChange(next: number) {
    if (!store.device) return
    const clamped = Math.max(0, Math.min(100, Math.round(next)))
    setValue(clamped)
    const deviceId = store.device.id
    pending.current = { deviceId, value: clamped }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      pending.current = null
      main.setBrightness(deviceId, clamped).catch(() => {
        notify(t('commonErr'), { icon: 'error' })
      })
    }, 250)
  }

  return createPortal(
    <LunaModal
      title={t('quickBrightness')}
      width={420}
      visible={props.visible}
      onClose={props.onClose}
    >
      <Row className="modal-setting-row">
        <Number
          value={value}
          title={t('brightnessPercent')}
          min={0}
          max={100}
          step={1}
          range={true}
          onChange={onChange}
        />
      </Row>
    </LunaModal>,
    document.body,
  )
}
