import { useCallback, useEffect, useRef, useState } from 'react'
import {
  markNotificationsRead,
  notificationHistoryKey,
  parseNotificationHistory,
  recordNotification,
  type NotificationEvent,
  type NotificationInput
} from './notificationHistory'

const EMPTY: NotificationEvent[] = []

function load(key: string | null): NotificationEvent[] {
  if (!key) return EMPTY
  try {
    return parseNotificationHistory(window.localStorage.getItem(key), Date.now())
  } catch {
    return EMPTY
  }
}

export function useNotificationHistory(account: string | null) {
  const key = account ? notificationHistoryKey(account) : null
  const activeKey = useRef(key)
  const [history, setHistory] = useState(() => ({ key, rows: load(key) }))
  useEffect(() => {
    activeKey.current = key
    setHistory((old) => old.key === key ? old : { key, rows: load(key) })
    return () => { activeKey.current = null }
  }, [key])
  useEffect(() => {
    if (!key || key !== history.key) return
    try {
      window.localStorage.setItem(key, JSON.stringify(history.rows))
    } catch {
      // The current session still retains its history if local storage is disabled.
    }
  }, [key, history])
  const record = useCallback((input: NotificationInput) => {
    if (!key || activeKey.current !== key) return
    setHistory((old) => {
      const current = old.key === key ? old.rows : load(key)
      const rows = recordNotification(current, input)
      return old.key === key && rows === current ? old : { key, rows }
    })
  }, [key])
  const markRead = useCallback((id?: string) => {
    if (!key || activeKey.current !== key) return
    setHistory((old) => {
      if (old.key !== key) return old
      const rows = markNotificationsRead(old.rows, id)
      return rows === old.rows ? old : { key, rows }
    })
  }, [key])
  return { rows: history.key === key ? history.rows : EMPTY, record, markRead }
}
