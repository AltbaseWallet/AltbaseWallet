import { useEffect, useState } from 'react'
import { ArrowDown, Check } from 'lucide-react'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { checkAppUpdate, type AppUpdateInfo, type AppUpdateStatus } from '../../services/appUpdateService'
import { useT } from '../../utils/i18n'

export function AppUpdateNotice() {
  const t = useT()
  const [update, setUpdate] = useState<AppUpdateInfo | null>(null)
  const [status, setStatus] = useState<AppUpdateStatus>({ phase: 'idle' })
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let active = true
    const refresh = () => {
      void checkAppUpdate({ ignoreDismissed: true }).then(result => { if (active) setUpdate(result) })
    }
    const bridge = window.altbaseWallet?.appUpdate
    const unsubscribe = bridge?.onStatus(setStatus)
    void bridge?.status().then(reply => {
      if (active && reply.ok && reply.result) setStatus(reply.result)
    }).catch(() => undefined)
    refresh()
    const timer = window.setInterval(refresh, 15 * 60_000)
    return () => { active = false; unsubscribe?.(); window.clearInterval(timer) }
  }, [])

  const downloading = status.phase === 'downloading'
  const ready = status.phase === 'ready'
  const manual = status.phase === 'manual' || !window.altbaseWallet?.appUpdate
  const version = downloading || ready ? status.version : update?.latestVersion
  if (!version) return null
  const percentage = status.total && status.received !== undefined
    ? Math.max(0, Math.min(100, Math.floor(100 * status.received / status.total))) : undefined
  const label = ready ? t('updateOnRestart') : downloading ? t('updateDownloading') : t('updateAvailableTitle')

  const download = async () => {
    if (!update || downloading || ready) return
    const wallet = window.altbaseWallet
    if (manual) {
      await wallet?.openExternal(update.downloadUrl).catch(() => undefined)
      return
    }
    setStatus({ phase: 'downloading', version })
    try {
      const result = await wallet?.appUpdate.download(version)
      if (!result?.ok || !result.result) throw Error()
      setStatus(result.result)
    } catch { setStatus({ phase: 'failed', version }) }
  }

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-9 w-9 shrink-0 !rounded-full !border-amber-400/45 !bg-amber-400/15 !p-0 !text-amber-200"
        icon={ready ? <Check size={18} /> : <ArrowDown size={18} />}
        aria-label={label}
        title={label}
        data-testid="wallet-update-arrow"
        onClick={() => setOpen(true)}
      />
      <Modal open={open} title={t('updateAvailableTitle')} onClose={() => setOpen(false)}>
        <div className="space-y-4 text-sm text-slate-300">
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
              <div className="text-xs text-slate-400">{t('updateCurrentVersion')}</div>
              <div className="mt-1 font-semibold text-white">{update?.currentVersion || __APP_VERSION__}</div>
            </div>
            <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
              <div className="text-xs text-slate-400">{t('updateLatestVersion')}</div>
              <div className="mt-1 font-semibold text-white">{version}</div>
            </div>
          </div>
          {downloading && (
            <div className="space-y-2" role="status">
              <div className="flex justify-between gap-2"><span>{t('updateDownloading')}</span>{percentage !== undefined && <span>{percentage}%</span>}</div>
              <progress max={100} value={percentage} className="h-2 w-full accent-indigo-500" aria-label={t('updateDownloading')} />
            </div>
          )}
          {ready && <p role="status" className="rounded-lg bg-emerald-500/10 p-3 text-emerald-200">{t('updateOnRestart')}</p>}
          {manual && !ready && !downloading && <p>{t('updateManual')}</p>}
          {status.phase === 'failed' && <p role="alert" className="text-rose-300">{t('updateDownloadFailed')}</p>}
          {!ready && !downloading && (
            <div className="flex justify-end">
              <Button icon={<ArrowDown size={17} />} onClick={() => { void download() }}>
                {manual ? t('updateOpenRelease') : t('updateInstallAction')}
              </Button>
            </div>
          )}
        </div>
      </Modal>
    </>
  )
}
