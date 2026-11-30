import { useEffect } from 'react'
import { useAppStore } from '@renderer/state/appStore'
import { Icon } from './Icon'

export function ToastHost({ insideDialog = false }: { insideDialog?: boolean }) {
  const toast = useAppStore((state) => state.toast)
  const dialogOpen = useAppStore((state) => state.dialog !== null)
  const dismiss = useAppStore((state) => state.dismissToast)

  useEffect(() => {
    if (!toast) return
    if (dialogOpen && !insideDialog) return
    const timer = window.setTimeout(() => dismiss(toast.id), 5000)
    return () => window.clearTimeout(timer)
  }, [toast, dismiss, dialogOpen, insideDialog])

  if (dialogOpen && !insideDialog) return null

  return (
    <div
      className="toast-host"
      role={toast?.tone === 'error' ? 'alert' : 'status'}
      aria-live={toast?.tone === 'error' ? 'assertive' : 'polite'}
    >
      {toast && (
        <div key={toast.id} className={`toast toast--${toast.tone}`}>
          <Icon name={toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'info'} size={18} />
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  )
}
