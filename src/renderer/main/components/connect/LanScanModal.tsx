import { createPortal } from 'react-dom'
import LunaModal from 'luna-modal/react'
import { useEffect, useState } from 'react'
import { t } from 'common/util'
import { ILanScanInterface, ILanScanOptions } from 'common/types'
import Style from './LanScanModal.module.scss'
import { IModalProps } from 'share/common/types'

interface IProps extends IModalProps {
  options: ILanScanOptions
  onApply: (options: ILanScanOptions) => void
}

/** 局域网发现设置：网卡选择、自定义范围与 ADB mDNS。 */
export default function LanScanModal(props: IProps) {
  const [interfaces, setInterfaces] = useState<ILanScanInterface[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [custom, setCustom] = useState('')
  const [mdns, setMdns] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!props.visible) return
    let alive = true
    setLoading(true)
    setError('')
    setCustom((props.options.cidrs || []).join(', '))
    setMdns(props.options.mdns !== false)
    main
      .getLanScanInterfaces()
      .then((list) => {
        if (!alive) return
        setInterfaces(list)
        setSelected(
          props.options.interfaces === undefined
            ? list.map((item) => item.name)
            : props.options.interfaces,
        )
      })
      .catch(() => {
        if (alive) setError(t('lanOptionsLoadFail'))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [props.visible])

  function toggle(name: string) {
    setSelected((current) =>
      current.includes(name)
        ? current.filter((item) => item !== name)
        : [...current, name],
    )
  }

  function apply() {
    const cidrs = custom.split(/[\s,;，；]+/).filter(Boolean)
    if (!mdns && !selected.length && !cidrs.length) {
      setError(t('lanOptionsEmpty'))
      return
    }
    props.onApply({
      interfaces: selected.length === interfaces.length ? undefined : selected,
      cidrs,
      mdns,
    })
  }

  return createPortal(
    <LunaModal
      title={t('lanAdvanced')}
      width={520}
      visible={props.visible}
      onClose={props.onClose}
    >
      <div className={Style.body}>
        <section>
          <div className={Style.title}>{t('lanInterfaces')}</div>
          <div className={Style.hint}>{t('lanInterfacesHint')}</div>
          <div className={Style.interfaces}>
            {loading ? (
              <div className={Style.empty}>{t('loading')}</div>
            ) : interfaces.length ? (
              interfaces.map((item) => (
                <label
                  className={Style.interfaceRow}
                  key={item.name + item.cidr}
                >
                  <input
                    type="checkbox"
                    checked={selected.includes(item.name)}
                    onChange={() => toggle(item.name)}
                  />
                  <span className={Style.interfaceName}>{item.name}</span>
                  <span className={Style.cidr}>{item.cidr}</span>
                  <span className={Style.count}>
                    {t('lanHostCount', { count: item.hosts })}
                  </span>
                </label>
              ))
            ) : (
              <div className={Style.empty}>{t('lanNoInterface')}</div>
            )}
          </div>
        </section>

        <section>
          <label className={Style.title} htmlFor="lan-custom-range">
            {t('lanCustomRange')}
          </label>
          <div className={Style.hint}>{t('lanCustomRangeHint')}</div>
          <input
            id="lan-custom-range"
            className={Style.input}
            value={custom}
            placeholder="192.168.1.10, 192.168.2.0/24"
            onChange={(e) => {
              setCustom(e.target.value)
              setError('')
            }}
          />
        </section>

        <label className={Style.checkRow}>
          <input
            type="checkbox"
            checked={mdns}
            onChange={(e) => {
              setMdns(e.target.checked)
              setError('')
            }}
          />
          <span>
            <b>{t('lanMdns')}</b>
            <small>{t('lanMdnsHint')}</small>
          </span>
        </label>

        {error ? <div className={Style.error}>{error}</div> : null}
        <div className={Style.actions}>
          <button className={Style.cancel} onClick={props.onClose}>
            {t('cancel')}
          </button>
          <button className={Style.apply} onClick={apply}>
            {t('lanApplyScan')}
          </button>
        </div>
      </div>
    </LunaModal>,
    document.body,
  )
}
