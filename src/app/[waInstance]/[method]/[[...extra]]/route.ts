import { NextRequest, NextResponse } from 'next/server'
import {
  getChatsByInstance,
  getGroupsByInstance,
  mockInstances,
  mockMessages,
  mockWebhookQueue,
  normalizeWhatsAppJid,
  upsertInstanceChat,
} from '@/lib/mock-data'
import { ensureStoreHydrated, persistChat, persistMessage } from '@/lib/persistence'
import {
  sendLiveWhatsAppContact,
  sendLiveWhatsAppFileByUrl,
  sendLiveWhatsAppInteractiveButtons,
  sendLiveWhatsAppLocation,
  sendLiveWhatsAppMediaBuffer,
  sendLiveWhatsAppMessage,
  sendLiveWhatsAppPoll,
  syncLiveWhatsAppGroups,
  type InteractiveButtonInput,
} from '@/lib/whatsapp-manager'

type RouteParams = {
  params: Promise<{ waInstance: string; method: string; extra?: string[] }>
}

async function resolveAuth(waInstance: string, extra?: string[]) {
  if (!waInstance.startsWith('waInstance')) {
    return { validPrefix: false as const, instance: undefined, token: '', arg: '' }
  }
  await ensureStoreHydrated()
  const idInstance = waInstance.slice('waInstance'.length)
  const token = extra?.[0] || ''
  const arg = extra?.[1] || ''
  const instance = mockInstances.find(
    (inst) => inst.id_instance === idInstance && inst.token === token
  )
  return { validPrefix: true as const, instance, token, arg }
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  const { waInstance, method, extra } = await params
  const auth = await resolveAuth(waInstance, extra)
  if (!auth.validPrefix) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  if (!auth.instance) {
    return NextResponse.json({ error: 'Invalid instance ID or API token' }, { status: 401 })
  }

  const instance = auth.instance

  if (method === 'getStateInstance') {
    const stateInstance =
      instance.status === 'authorized'
        ? 'authorized'
        : instance.status === 'connecting'
          ? 'starting'
          : 'notAuthorized'
    return NextResponse.json({ stateInstance })
  }

  if (method === 'getSettings') {
    const digits = instance.phone_number?.replace(/\D/g, '') || instance.id_instance
    return NextResponse.json({
      wid: `${digits}@c.us`,
      webhookUrl: instance.webhook_url || '',
      webhookUrlToken: instance.webhook_secret || '',
      delaySendMessagesMilliseconds: 0,
      markIncomingMessagesReaded: instance.marking === 'read' ? 'yes' : 'no',
      incomingWebhook: instance.webhook_type === 'http' ? 'yes' : 'no',
      outgoingWebhook: 'yes',
      outgoingMessageWebhook: 'yes',
      stateWebhook: 'yes',
    })
  }

  if (method === 'getChats' || method === 'getContacts') {
    try {
      await syncLiveWhatsAppGroups(instance.id, { force: true })
    } catch {
      // continue with cached chats/groups
    }

    const groups = getGroupsByInstance(instance.id)
    const chats = getChatsByInstance(instance.id)
    const byJid = new Map<string, { id: string; name: string; isGroup: boolean; archived: boolean }>()

    for (const g of groups) {
      byJid.set(g.jid, { id: g.jid, name: g.name, isGroup: true, archived: false })
    }
    for (const c of chats) {
      if (!byJid.has(c.jid)) {
        byJid.set(c.jid, {
          id: c.jid,
          name: c.name || c.jid,
          isGroup: c.is_group,
          archived: c.archived,
        })
      }
    }

    const list = Array.from(byJid.values())
    if (method === 'getContacts') {
      return NextResponse.json(
        list.map((item) => ({
          id: item.id,
          name: item.name,
          type: item.isGroup ? 'group' : 'user',
        }))
      )
    }

    return NextResponse.json(
      list.map((item) => ({
        id: item.id,
        name: item.name,
        archive: item.archived,
        notSpam: true,
        ephemeralExpiration: 0,
        ephemeralSettingTimestamp: 0,
      }))
    )
  }

  if (method === 'receiveNotification') {
    const queue = mockWebhookQueue.filter((item) => item.instance_id === instance.id)
    const nextItem = queue[0]
    if (!nextItem) {
      return NextResponse.json(null)
    }
    return NextResponse.json({
      receiptId: 1,
      body: nextItem.payload,
    })
  }

  return NextResponse.json({ error: `Unsupported Green-API GET method: ${method}` }, { status: 404 })
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const { waInstance, method, extra } = await params
  const auth = await resolveAuth(waInstance, extra)
  if (!auth.validPrefix) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  if (!auth.instance) {
    return NextResponse.json({ error: 'Invalid instance ID or API token' }, { status: 401 })
  }

  const instance = auth.instance

  if (method === 'sendMessage') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const messageText = String(body.message || '').trim()

      if (!rawChatId || !messageText) {
        return NextResponse.json(
          { error: 'chatId and message are required' },
          { status: 400 }
        )
      }

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppMessage(instance.id, targetJid, messageText)

      const now = new Date().toISOString()
      const chat = upsertInstanceChat({
        instanceId: instance.id,
        jid: targetJid,
        updatedAt: now,
      })

      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'text' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: messageText },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: body.quotedMessageId || null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'WhatsApp session is not connected',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          {
            error: live.error || 'WhatsApp session is not connected',
            idMessage: msgId,
            status: 'failed',
          },
          { status: 503 }
        )
      }

      return NextResponse.json({
        idMessage: live.waMessageId || msgId,
      })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendFileByUrl') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || '').trim()
      const urlFile = String(body.urlFile || '').trim()
      const fileName = body.fileName ? String(body.fileName) : undefined
      const caption = body.caption ? String(body.caption) : undefined

      if (!rawChatId || !urlFile) {
        return NextResponse.json(
          { error: 'chatId and urlFile are required' },
          { status: 400 }
        )
      }

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppFileByUrl(
        instance.id,
        targetJid,
        urlFile,
        fileName,
        caption
      )
      const now = new Date().toISOString()
      const chat = upsertInstanceChat({
        instanceId: instance.id,
        jid: targetJid,
        updatedAt: now,
      })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: (live.mediaType || 'document') as 'image' | 'video' | 'audio' | 'document',
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: caption || fileName || urlFile, caption: caption || undefined, filename: fileName || undefined },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: urlFile,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send file',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          {
            error: live.error || 'Failed to send file',
            idMessage: msgId,
            status: 'failed',
          },
          { status: 503 }
        )
      }

      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendFileByUpload') {
    try {
      const form = await request.formData()
      const rawChatId = String(form.get('chatId') || '').trim()
      const file = form.get('file')
      const fileName = form.get('fileName') ? String(form.get('fileName')) : undefined
      const caption = form.get('caption') ? String(form.get('caption')) : undefined

      if (!rawChatId || !(file instanceof File)) {
        return NextResponse.json(
          { error: 'chatId and file (multipart upload) are required' },
          { status: 400 }
        )
      }

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const buffer = Buffer.from(await file.arrayBuffer())
      const live = await sendLiveWhatsAppMediaBuffer(instance.id, targetJid, buffer, {
        mimeType: file.type || null,
        fileName: fileName || file.name || 'attachment',
        caption,
      })

      const now = new Date().toISOString()
      const chat = upsertInstanceChat({
        instanceId: instance.id,
        jid: targetJid,
        updatedAt: now,
      })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: (live.mediaType || 'document') as 'image' | 'video' | 'audio' | 'document',
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: caption || fileName || file.name, caption: caption || undefined, filename: fileName || file.name },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: file.size,
        media_mime_type: file.type || null,
        error_message: live.sent ? null : live.error || 'Failed to upload/send file',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          {
            error: live.error || 'Failed to send file',
            idMessage: msgId,
            status: 'failed',
          },
          { status: 503 }
        )
      }

      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid multipart upload payload' }, { status: 400 })
    }
  }

  if (
    method === 'sendInteractiveButtons' ||
    method === 'sendInteractiveButtonsReply' ||
    method === 'sendButtons'
  ) {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const messageBody = String(body.body || body.message || '').trim()
      const header = body.header ? String(body.header).trim() : undefined
      const footer = body.footer ? String(body.footer).trim() : undefined
      const rawButtons: Array<Record<string, unknown>> = Array.isArray(body.buttons)
        ? body.buttons
        : []

      if (!rawChatId || !messageBody || rawButtons.length === 0) {
        return NextResponse.json(
          { error: 'chatId, body, and buttons[] are required' },
          { status: 400 }
        )
      }

      const buttons: InteractiveButtonInput[] = rawButtons.slice(0, 3).map((b, idx) => {
        const rawType = String(b.type || (method === 'sendInteractiveButtonsReply' ? 'reply' : 'url')).toLowerCase()
        const normalizedType: InteractiveButtonInput['type'] =
          rawType === 'url' || rawType === 'call' || rawType === 'copy' || rawType === 'reply'
            ? rawType
            : 'reply'
        return {
          type: normalizedType,
          buttonId: b.buttonId ? String(b.buttonId) : `btn_${idx + 1}`,
          buttonText: String(b.buttonText || b.displayText || b.text || 'Open'),
          url: b.url ? String(b.url) : undefined,
          phoneNumber: b.phoneNumber ? String(b.phoneNumber) : undefined,
          copyCode: b.copyCode ? String(b.copyCode) : undefined,
        }
      })

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppInteractiveButtons(instance.id, targetJid, {
        header,
        body: messageBody,
        footer,
        buttons,
      })

      const now = new Date().toISOString()
      const chat = upsertInstanceChat({ instanceId: instance.id, jid: targetJid, updatedAt: now })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'buttons' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: live.renderedText || messageBody, header, footer, buttons },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send interactive buttons',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          { error: live.error || 'Failed to send interactive buttons', idMessage: msgId, status: 'failed' },
          { status: 503 }
        )
      }

      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendTemplateButtons') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const messageBody = String(body.message || body.body || '').trim()
      const footer = body.footer ? String(body.footer).trim() : undefined
      const rawTemplates: Array<Record<string, any>> = Array.isArray(body.templateButtons)
        ? body.templateButtons
        : []

      if (!rawChatId || !messageBody || rawTemplates.length === 0) {
        return NextResponse.json(
          { error: 'chatId, message, and templateButtons[] are required' },
          { status: 400 }
        )
      }

      const buttons: InteractiveButtonInput[] = rawTemplates.slice(0, 3).map((tb, idx) => {
        if (tb.urlButton) {
          return {
            type: 'url' as const,
            buttonId: `tpl_${idx + 1}`,
            buttonText: String(tb.urlButton.displayText || 'Open'),
            url: String(tb.urlButton.url || ''),
          }
        }
        if (tb.callButton) {
          return {
            type: 'call' as const,
            buttonId: `tpl_${idx + 1}`,
            buttonText: String(tb.callButton.displayText || 'Call'),
            phoneNumber: String(tb.callButton.phoneNumber || ''),
          }
        }
        return {
          type: 'reply' as const,
          buttonId: String(tb.quickReplyButton?.id || `tpl_${idx + 1}`),
          buttonText: String(tb.quickReplyButton?.displayText || 'OK'),
        }
      })

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppInteractiveButtons(instance.id, targetJid, {
        body: messageBody,
        footer,
        buttons,
      })

      const now = new Date().toISOString()
      const chat = upsertInstanceChat({ instanceId: instance.id, jid: targetJid, updatedAt: now })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'template' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: live.renderedText || messageBody, footer, buttons },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send template buttons',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          { error: live.error || 'Failed to send template buttons', idMessage: msgId, status: 'failed' },
          { status: 503 }
        )
      }

      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendListMessage') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const title = body.title ? String(body.title).trim() : undefined
      const messageBody = String(body.message || body.body || '').trim()
      const footer = body.footer ? String(body.footer).trim() : undefined
      const sections: Array<{ title?: string; rows?: Array<{ title?: string; description?: string }> }> =
        Array.isArray(body.sections) ? body.sections : []

      if (!rawChatId || !messageBody) {
        return NextResponse.json({ error: 'chatId and message are required' }, { status: 400 })
      }

      const menuLines: string[] = []
      let num = 1
      for (const sec of sections) {
        if (sec.title) menuLines.push(`\n*${sec.title}*`)
        for (const row of sec.rows || []) {
          const rowTitle = String(row.title || '').trim()
          const desc = row.description ? ` — ${String(row.description).trim()}` : ''
          if (rowTitle) menuLines.push(`${num++}. ${rowTitle}${desc}`)
        }
      }
      const composed = [title ? `*${title}*` : '', messageBody, menuLines.join('\n'), footer ? `_${footer}_` : '']
        .filter(Boolean)
        .join('\n\n')

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppMessage(instance.id, targetJid, composed)
      const now = new Date().toISOString()
      const chat = upsertInstanceChat({ instanceId: instance.id, jid: targetJid, updatedAt: now })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'list' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: composed, title, footer, sections },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send list message',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          { error: live.error || 'Failed to send list message', idMessage: msgId, status: 'failed' },
          { status: 503 }
        )
      }
      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendPoll') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const question = String(body.message || body.question || '').trim()
      const rawOptions: Array<string | { optionName?: string }> = Array.isArray(body.options)
        ? body.options
        : []
      const values = rawOptions
        .map((o) => (typeof o === 'string' ? o : String(o?.optionName || '')))
        .filter(Boolean)

      if (!rawChatId || !question || values.length < 2) {
        return NextResponse.json(
          { error: 'chatId, message, and at least 2 options are required' },
          { status: 400 }
        )
      }

      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppPoll(instance.id, targetJid, {
        question,
        values,
        multipleAnswers: Boolean(body.multipleAnswers),
      })
      const now = new Date().toISOString()
      const chat = upsertInstanceChat({ instanceId: instance.id, jid: targetJid, updatedAt: now })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'poll' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: `${question}\n${values.map((v, i) => `${i + 1}. ${v}`).join('\n')}` },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send poll',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          { error: live.error || 'Failed to send poll', idMessage: msgId, status: 'failed' },
          { status: 503 }
        )
      }
      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendLocation') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const latitude = Number(body.latitude)
      const longitude = Number(body.longitude)
      if (!rawChatId || Number.isNaN(latitude) || Number.isNaN(longitude)) {
        return NextResponse.json(
          { error: 'chatId, latitude, and longitude are required' },
          { status: 400 }
        )
      }
      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppLocation(instance.id, targetJid, {
        latitude,
        longitude,
        name: body.nameLocation ? String(body.nameLocation) : body.name ? String(body.name) : undefined,
        address: body.address ? String(body.address) : undefined,
      })
      const now = new Date().toISOString()
      const chat = upsertInstanceChat({ instanceId: instance.id, jid: targetJid, updatedAt: now })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'location' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: body.nameLocation || body.address || `${latitude}, ${longitude}` },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send location',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          { error: live.error || 'Failed to send location', idMessage: msgId, status: 'failed' },
          { status: 503 }
        )
      }
      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'sendContact') {
    try {
      const body = await request.json()
      const rawChatId = String(body.chatId || body.phone || '').trim()
      const contact = body.contact || body
      const phoneContact = String(contact.phoneContact || '').trim()
      if (!rawChatId || !phoneContact) {
        return NextResponse.json(
          { error: 'chatId and contact.phoneContact are required' },
          { status: 400 }
        )
      }
      const targetJid = normalizeWhatsAppJid(rawChatId)
      const live = await sendLiveWhatsAppContact(instance.id, targetJid, {
        phoneContact,
        firstName: contact.firstName ? String(contact.firstName) : undefined,
        lastName: contact.lastName ? String(contact.lastName) : undefined,
        company: contact.company ? String(contact.company) : undefined,
      })
      const now = new Date().toISOString()
      const chat = upsertInstanceChat({ instanceId: instance.id, jid: targetJid, updatedAt: now })
      const msgId = `msg-${Date.now()}`
      const newMessage = {
        id: msgId,
        instance_id: instance.id,
        chat_id: chat.id,
        type: 'contact' as const,
        direction: 'outgoing' as const,
        status: live.sent ? ('sent' as const) : ('failed' as const),
        content: { body: [contact.firstName, contact.lastName, phoneContact].filter(Boolean).join(' ') },
        timestamp: now,
        message_id_wa: live.waMessageId || null,
        quoted_message_id: null,
        media_url: null,
        media_size: null,
        media_mime_type: null,
        error_message: live.sent ? null : live.error || 'Failed to send contact',
        is_from_me: true,
        created_at: now,
        updated_at: now,
      }
      mockMessages.push(newMessage)
      chat.last_message_id = msgId
      await Promise.all([persistMessage(newMessage), persistChat(chat)])

      if (!live.sent) {
        return NextResponse.json(
          { error: live.error || 'Failed to send contact', idMessage: msgId, status: 'failed' },
          { status: 503 }
        )
      }
      return NextResponse.json({ idMessage: live.waMessageId || msgId })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }
  }

  if (method === 'getGroupData') {
    try {
      const body = await request.json().catch(() => ({}))
      const groupId = String(body.groupId || '')
      await syncLiveWhatsAppGroups(instance.id)
      const group = getGroupsByInstance(instance.id).find(
        (g) => g.jid === groupId || g.id === groupId
      )
      if (!group) {
        return NextResponse.json({ error: 'Group not found' }, { status: 404 })
      }
      return NextResponse.json({
        groupId: group.jid,
        subject: group.name,
        owner: group.owner_jid,
        creation: group.created_at,
        participants: group.participants.map((p) => ({
          id: p.jid,
          isAdmin: p.is_admin,
          isSuperAdmin: false,
        })),
      })
    } catch {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
    }
  }

  return NextResponse.json({ error: `Unsupported Green-API POST method: ${method}` }, { status: 404 })
}

export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  const { waInstance, method, extra } = await params
  const auth = await resolveAuth(waInstance, extra)
  if (!auth.validPrefix) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  if (!auth.instance) {
    return NextResponse.json({ error: 'Invalid instance ID or API token' }, { status: 401 })
  }

  if (method === 'deleteNotification') {
    const idx = mockWebhookQueue.findIndex((item) => item.instance_id === auth.instance!.id)
    if (idx !== -1) {
      mockWebhookQueue.splice(idx, 1)
    }
    return NextResponse.json({ result: true })
  }

  return NextResponse.json({ error: `Unsupported Green-API DELETE method: ${method}` }, { status: 404 })
}
