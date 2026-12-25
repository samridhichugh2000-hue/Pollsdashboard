import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/lib/db/client'
import { deriveAudienceLabel, buildHuntGroupEmailMap } from '@/lib/utils'

// Public, API-key-gated feed of every released poll across all departments —
// active and expired — for visibility only. Deliberately excludes questions,
// remarks, and poll_responses: this endpoint's only job is "is there a poll,
// when did it open/close, is it live, where do I go to answer it".

// Statuses that mean "this poll has actually gone out to recipients".
// RESULTS_SHARED / RMS_PUBLISHED / RESULTS_UPLOADED only happen after a poll
// has already closed, so they count as closed/expired here too — same as
// CLOSED itself. ARCHIVED is deliberately excluded: an archived poll has been
// pulled from view and should not resurface in this visibility feed.
const RELEASED_STATUSES = ['SENT', 'REMINDER_SENT', 'CLOSED', 'RESULTS_SHARED', 'RMS_PUBLISHED', 'RESULTS_UPLOADED']

// Statuses where the poll is still open and accepting responses.
const ACTIVE_STATUSES = ['SENT', 'REMINDER_SENT']

interface PollRow {
  id: string
  topic: string
  department: string
  status: string
  sent_at: string | null
  closed_at: string | null
  deadline: string | null
  ms_form_link: string | null
  recipient_email: string | null
  release_emails: string | null
}

function csvEscape(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

const CSV_COLUMNS = ['id', 'topic', 'department', 'release_date', 'closure_date', 'is_accepting_responses', 'poll_state', 'response_link'] as const

function toCsv(polls: Record<(typeof CSV_COLUMNS)[number], string | boolean | null>[]): string {
  const header = CSV_COLUMNS.join(',')
  const lines = polls.map(p => CSV_COLUMNS.map(col => csvEscape(String(p[col] ?? ''))).join(','))
  return [header, ...lines].join('\r\n')
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'x-api-key, Content-Type',
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

export async function GET(req: NextRequest) {
  const apiKey = req.headers.get('x-api-key')
  const expectedKey = process.env.ALL_POLLS_API_KEY

  if (!expectedKey) {
    return NextResponse.json({ error: 'API not configured.' }, { status: 503, headers: CORS_HEADERS })
  }
  if (apiKey !== expectedKey) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401, headers: CORS_HEADERS })
  }

  try {
    const db = getDb()
    const [result, huntGroupsResult] = await Promise.all([
      db.execute(`
        SELECT id, topic, department, status, sent_at, closed_at, deadline, ms_form_link, recipient_email, release_emails
        FROM polls
        WHERE status IN (${RELEASED_STATUSES.map(s => `'${s}'`).join(',')})
        ORDER BY sent_at DESC
      `),
      db.execute('SELECT name, email FROM hunt_groups'),
    ])

    const rows = result.rows as unknown as PollRow[]
    const huntGroupsByEmail = buildHuntGroupEmailMap(huntGroupsResult.rows as unknown as { name: string; email: string }[])
    const now = Date.now()
    const appUrl = process.env.NEXTAUTH_URL?.replace('http://localhost:3000', 'https://pollsdashboard.vercel.app') ?? 'https://pollsdashboard.vercel.app'

    const polls = rows.map(row => {
      const closureDate = row.closed_at ?? row.deadline ?? null
      const isPastClosure = closureDate ? new Date(closureDate).getTime() < now : false
      const isAcceptingResponses = ACTIVE_STATUSES.includes(row.status) && !row.closed_at && !isPastClosure

      return {
        id: row.id,
        topic: row.topic,
        department: deriveAudienceLabel(row, huntGroupsByEmail),
        release_date: row.sent_at,
        closure_date: closureDate,
        is_accepting_responses: isAcceptingResponses,
        poll_state: isAcceptingResponses ? 'active' : 'expired',
        response_link: row.ms_form_link ?? `${appUrl}/respond/${row.id}`,
      }
    })

    const format = req.nextUrl.searchParams.get('format')
    if (format === 'csv') {
      const csv = toCsv(polls)
      return new NextResponse(csv, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="all-polls.csv"',
        },
      })
    }

    return NextResponse.json({ polls }, { status: 200, headers: CORS_HEADERS })
  } catch (err) {
    console.error('All polls public API error:', err)
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500, headers: CORS_HEADERS })
  }
}
