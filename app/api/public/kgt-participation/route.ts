import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/lib/db/client'

// Public, API-key-gated lookup: given an employee's emp_code, return which
// KGT (ownership-transfer) requests they've responded to and the count.
//
// KGT requests live in the same `polls` table as regular HR polls, tagged
// request_type = 'KGT' (see lib/db/schema.ts). Respondent identity inside
// poll_responses.response_data is tracked by email, not emp_code, so emp_code
// is resolved to an email via the employees cache first — unlike
// employee-participation's email-only lookup, this endpoint genuinely needs
// employees to be populated (and synced with emp codes via POST
// /api/employees) for a match to be possible.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'x-api-key, Content-Type',
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

interface ResponseEntry {
  email?: string
  respondent?: string
  submitted_at?: string
}

interface KgtPollRow {
  poll_id: string
  topic: string
  department: string
  status: string
  sent_at: string | null
  closed_at: string | null
  deadline: string | null
  response_data: string | null
}

export async function GET(req: NextRequest) {
  const apiKey = req.headers.get('x-api-key')
  const expectedKey = process.env.TRAINER_DASHBOARD_API_KEY

  if (!expectedKey) {
    return NextResponse.json({ error: 'API not configured.' }, { status: 503, headers: CORS_HEADERS })
  }
  if (apiKey !== expectedKey) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401, headers: CORS_HEADERS })
  }

  const empCode = req.nextUrl.searchParams.get('emp_code')?.trim()
  if (!empCode) {
    return NextResponse.json({ error: 'emp_code query parameter is required.' }, { status: 400, headers: CORS_HEADERS })
  }

  try {
    const db = getDb()

    const employeeResult = await db.execute({
      sql: 'SELECT email_address, first_name, last_name FROM employees WHERE emp_code = ?',
      args: [empCode],
    })
    const employee = employeeResult.rows[0] as unknown as { email_address: string; first_name: string | null; last_name: string | null } | undefined

    if (!employee?.email_address) {
      return NextResponse.json(
        { error: 'No employee found for this emp_code.', emp_code: empCode },
        { status: 404, headers: CORS_HEADERS }
      )
    }

    const email = employee.email_address.toLowerCase()
    const name = [employee.first_name, employee.last_name].filter(Boolean).join(' ') || null

    const kgtResult = await db.execute(`
      SELECT p.id as poll_id, p.topic, p.department, p.status, p.sent_at, p.closed_at, p.deadline, pr.response_data
      FROM poll_responses pr
      JOIN polls p ON p.id = pr.poll_id
      WHERE p.request_type = 'KGT' AND pr.response_data IS NOT NULL
    `)

    const seenPollIds = new Set<string>()
    const kgtsParticipated: {
      kgt_id: string
      topic: string
      department: string
      submitted_at: string | null
      release_date: string | null
      closure_date: string | null
    }[] = []

    for (const row of kgtResult.rows as unknown as KgtPollRow[]) {
      if (seenPollIds.has(row.poll_id) || !row.response_data) continue

      try {
        const entries = JSON.parse(row.response_data) as ResponseEntry[]
        const match = entries.find(e => e.email?.toLowerCase() === email)
        if (match) {
          seenPollIds.add(row.poll_id)
          kgtsParticipated.push({
            kgt_id: row.poll_id,
            topic: row.topic,
            department: row.department,
            submitted_at: match.submitted_at ?? null,
            release_date: row.sent_at,
            closure_date: row.closed_at ?? row.deadline ?? null,
          })
        }
      } catch {
        // malformed response_data — skip
      }
    }

    kgtsParticipated.sort((a, b) => (b.submitted_at ?? '').localeCompare(a.submitted_at ?? ''))

    return NextResponse.json({
      emp_code: empCode,
      email,
      name,
      kgt_count: kgtsParticipated.length,
      kgts: kgtsParticipated,
    }, { status: 200, headers: CORS_HEADERS })
  } catch (err) {
    console.error('KGT participation public API error:', err)
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500, headers: CORS_HEADERS })
  }
}
