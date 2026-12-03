import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getMessages, markMessageRead, markAllRead } from '../api/messages.js'
import { useAuth } from '../context/AuthContext.jsx'
import Card from '../ui/Card.jsx'
import Button from '../ui/Button.jsx'
import { timeAgo } from '../lib/format.js'
import { useConfig } from '../config/ConfigContext'

// Icons follow the notifying state's `tone` from the industry config (the
// entity engine stamps it on each message), never an entity-type-specific key.
const TONE_ICON = {
  green: <path d="M20 6L9 17l-5-5" />,
  red: <path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />,
  amber: <path d="M12 6v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />,
  orange: <path d="M12 6v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />,
  info: <path d="M12 16v-4M12 8h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />,
}

function MsgIcon({ tone }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {TONE_ICON[tone] || TONE_ICON.info}
    </svg>
  )
}

function unwrap(d) {
  return Array.isArray(d?.messages) ? d.messages : Array.isArray(d) ? d : d?.items ?? []
}

export default function Messages() {
  const { user } = useAuth()
  const ownerId = user?.id
  const qc = useQueryClient()
  const cfg = useConfig()

  const { data, isLoading } = useQuery({
    queryKey: ['messages', ownerId],
    queryFn: () => getMessages(ownerId),
    enabled: !!ownerId,
    refetchInterval: 15000,
  })

  const invalidate = () => qc.invalidateQueries({ queryKey: ['messages', ownerId] })
  const readMut = useMutation({ mutationFn: markMessageRead, onSuccess: invalidate })
  const readAllMut = useMutation({ mutationFn: () => markAllRead(ownerId), onSuccess: invalidate })

  const messages = unwrap(data)
  const unread = data?.unread ?? messages.filter((m) => !m.read).length

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Messages</h1>
          <p className="text-slate-500 text-sm mt-1">Updates from across {cfg.company.name}.</p>
        </div>
        {unread > 0 && (
          <Button variant="outline" size="sm" onClick={() => readAllMut.mutate()} disabled={readAllMut.isPending}>
            Mark all read
          </Button>
        )}
      </div>

      <Card bodyClassName="!p-0">
        {isLoading && <p className="text-slate-500 p-5">Loading…</p>}
        {!isLoading && messages.length === 0 && (
          <p className="text-slate-500 text-center py-10">No messages yet.</p>
        )}
        {messages.map((m) => (
          <button
            key={m.id}
            onClick={() => !m.read && readMut.mutate(m.id)}
            className={`w-full text-left flex gap-3 px-5 py-4 border-b border-slate-100 last:border-0 transition-colors ${
              m.read ? 'hover:bg-slate-50' : 'bg-meridian-tint/40 hover:bg-meridian-tint/60'
            }`}
          >
            <span className={`mt-0.5 ${m.read ? 'text-slate-400' : 'text-meridian-blue'}`}>
              <MsgIcon tone={m.tone} />
            </span>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className={`text-sm ${m.read ? 'text-slate-700' : 'font-medium text-slate-900'}`}>{m.title}</span>
                <span className="text-xs text-slate-400 whitespace-nowrap">{timeAgo(m.created_at)}</span>
              </div>
              {m.body && <p className="text-sm text-slate-500 mt-0.5">{m.body}</p>}
            </div>
            {!m.read && <span className="mt-1.5 w-2 h-2 rounded-full bg-meridian-blue flex-none" aria-label="unread" />}
          </button>
        ))}
      </Card>
    </div>
  )
}
