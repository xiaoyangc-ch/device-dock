import Sidebar from './components/layout/Sidebar'
import PageHead from './components/layout/PageHead'
import Logcat from './components/logcat/Logcat'
import Shell from './components/shell/Shell'
import Overview from './components/overview/Overview'
import Screenshot from './components/screenshot/Screenshot'
import Process from './components/process/Process'
import Performance from './components/performance/Performance'
import Disk from './components/disk/Disk'
import Application from './components/application/Application'
import File from './components/file/File'
import ConnectPage from './components/connect/ConnectPage'
import Style from './App.module.scss'
import { observer } from 'mobx-react-lite'
import { useState, useEffect, PropsWithChildren, FC } from 'react'
import store from './store'
import ErrorBoundary from 'share/renderer/components/ErrorBoundary'
import { t } from 'common/util'

export default observer(function App() {
  useEffect(() => {
    // 全屏时原生标题栏隐藏，内容要顶到顶部（body class 由样式表接管）
    const off = main.on('fullScreenChange', (fullScreen: boolean) => {
      document.body.classList.toggle('native-titlebar-fullscreen', !!fullScreen)
    })
    return () => {
      off()
    }
  }, [])

  const deviceKey = store.device ? store.device.id : ''

  return (
    <div className={Style.shell}>
      <Sidebar />
      <div className={Style.main}>
        {store.ready ? (
          <>
            {store.panel !== 'file' && <PageHead />}
            <div className={Style.panels}>
              {/*
                连接页保留输入、滚动位置和列表选中行；其余页面按设备重建，
                文件、终端、日志等不用各自处理「设备已换」。
              */}
              <Panel panel="connect">
                <ErrorBoundary name="connect">
                  <ConnectPage />
                </ErrorBoundary>
              </Panel>
              <Panel key={`overview:${deviceKey}`} panel="overview">
                <ErrorBoundary name="overview">
                  <Overview />
                </ErrorBoundary>
              </Panel>
              <Panel key={`application:${deviceKey}`} panel="application">
                <ErrorBoundary name="application">
                  <Application />
                </ErrorBoundary>
              </Panel>
              <Panel key={`screenshot:${deviceKey}`} panel="screenshot">
                <ErrorBoundary name="screenshot">
                  <Screenshot />
                </ErrorBoundary>
              </Panel>
              <Panel key={`logcat:${deviceKey}`} panel="logcat">
                <ErrorBoundary name="logcat">
                  <Logcat />
                </ErrorBoundary>
              </Panel>
              <Panel key={`shell:${deviceKey}`} panel="shell">
                <ErrorBoundary name="shell">
                  <Shell />
                </ErrorBoundary>
              </Panel>
              <Panel key={`process:${deviceKey}`} panel="process">
                <ErrorBoundary name="process">
                  <Process />
                </ErrorBoundary>
              </Panel>
              <Panel key={`performance:${deviceKey}`} panel="performance">
                <ErrorBoundary name="performance">
                  <Performance />
                </ErrorBoundary>
              </Panel>
              <Panel key={`disk:${deviceKey}`} panel="disk">
                <ErrorBoundary name="disk">
                  <Disk />
                </ErrorBoundary>
              </Panel>
              <Panel key={`file:${deviceKey}`} panel="file">
                <ErrorBoundary name="file">
                  <File />
                </ErrorBoundary>
              </Panel>
            </div>
          </>
        ) : (
          <div className={Style.ready}>{t('connectingDevice')}</div>
        )}
      </div>
    </div>
  )
})

interface IPanelProps {
  panel: string
}

/**
 * 懒挂载面板：第一次切到才渲染，之后只用 visibility 隐藏。
 * 全部常驻会同时跑 10 个页面的轮询；每次卸载重挂则丢状态（文件列表、终端会话）。
 */
const Panel: FC<PropsWithChildren<IPanelProps>> = observer(
  function Panel(props) {
    const [mounted, setMounted] = useState(false)

    const visible = store.panel === props.panel
    if (visible && !mounted) setMounted(true)

    const style: React.CSSProperties = visible
      ? {}
      : {
          opacity: 0,
          pointerEvents: 'none',
          // 只设 opacity 的话隐藏面板里的按钮仍能被 Tab 聚焦
          visibility: 'hidden',
        }

    return (
      <div className={Style.panel} style={style}>
        {mounted ? props.children : null}
      </div>
    )
  },
)
