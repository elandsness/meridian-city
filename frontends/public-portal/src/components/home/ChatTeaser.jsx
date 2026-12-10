import { Link } from 'react-router-dom'
import { useConfig } from '../../config/ConfigContext'
import Card from '../../ui/Card.jsx'
import Button from '../../ui/Button.jsx'

// Home `chat-teaser` module. Copy comes from the industry config: the assistant
// name from company.assistant.name and the subtitle from the module's own
// `subtitle` prop, else "Ask me anything about <company.name>".
export default function ChatTeaser({ title, subtitle }) {
  const cfg = useConfig()
  const companyName = cfg.company?.name
  const assistantName = title ?? cfg.company?.assistant?.name ?? (companyName ? `${companyName} Assistant` : 'Assistant')
  const blurb = subtitle ?? (companyName ? `Ask me anything about ${companyName}` : 'Ask me anything')

  return (
    <Card
      className="border-0"
      bodyClassName="!p-0"
    >
      <div
        className="rounded-2xl px-6 py-5 flex items-center justify-between gap-4"
        style={{ background: 'color-mix(in srgb, var(--brand) 8%, white)' }}
      >
        <div className="flex items-center gap-4">
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center text-white text-lg shrink-0"
            style={{ background: 'var(--brand)' }}
          >
            💬
          </div>
          <div>
            <div className="font-semibold text-slate-900">{assistantName}</div>
            <div className="text-sm text-slate-500">{blurb}</div>
          </div>
        </div>
        <Button to="/messages" variant="primary" size="sm" className="shrink-0">
          Chat now →
        </Button>
      </div>
    </Card>
  )
}
