import { NextRequest, NextResponse } from 'next/server'
import { mockPartnerClientsList } from '@/lib/mock-data'

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const index = mockPartnerClientsList.findIndex((c) => c.id === id)
  if (index === -1) {
    return NextResponse.json({ error: 'Client not found' }, { status: 404 })
  }

  mockPartnerClientsList.splice(index, 1)
  return NextResponse.json({ success: true })
}
