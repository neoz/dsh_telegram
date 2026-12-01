import { mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { displayName, hasBotMention, logEntryFor, parseInbound, saveObservedPhoto, stripBotMention, toInbound, type TelegramMessage } from '../src/inbound.ts'
import { ACK_REACTION } from '../src/channel.ts'
import { FakeTelegramApi } from './helpers/fake-api.ts'

let dir: string
let api: FakeTelegramApi
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inbound-'))
  api = new FakeTelegramApi()
})
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const ann = { id: 7, is_bot: false, username: 'ann', first_name: 'Ann' }
const options = () => ({ api, inboxDir: join(dir, 'inbox'), botId: 1, botUsername: 'dshbot', log: { warn: () => {} } })

function msg(extra: Partial<TelegramMessage>, type: TelegramMessage['chat']['type'] = 'private'): TelegramMessage {
  return { message_id: 10, date: 1_700_000_000, chat: { id: 5, type }, from: ann, ...extra }
}

describe('mentions and names', () => {
  it('detects a mention entity for the bot only', () => {
    const entities = [{ type: 'mention', offset: 0, length: 7 }]
    expect(hasBotMention('@dshbot hi', entities, 'dshbot', 1)).toBe(true)
    expect(hasBotMention('@other hi', [{ type: 'mention', offset: 0, length: 6 }], 'dshbot', 1)).toBe(false)
    expect(hasBotMention(undefined, undefined, 'dshbot', 1)).toBe(false)
  })
  it('detects a text_mention linking the bot id, as Telegram Desktop sends a picked suggestion', () => {
    const linking = (id: number) => [{ type: 'text_mention', offset: 0, length: 7, user: { id } }]
    expect(hasBotMention('@dshbot hi', linking(1), 'dshbot', 1)).toBe(true)
    expect(hasBotMention('Ann hi', linking(7), 'dshbot', 1)).toBe(false)
  })
  it('strips the mention and trims', () => {
    expect(stripBotMention('@dshbot  hello', 'dshbot')).toBe('hello')
  })
  it('labels users', () => {
    expect(displayName(ann)).toBe('@ann (Ann)')
    expect(displayName({ id: 9, is_bot: false, first_name: 'Bob' })).toBe('id:9 (Bob)')
  })
  it('logEntryFor records a photo-only message', () => {
    expect(logEntryFor(msg({ photo: [{ file_id: 'p', file_unique_id: 'up', width: 1, height: 1 }] })).text).toBe('[photo]')
  })
  it('logEntryFor keeps the sticker emoji', () => {
    expect(logEntryFor(msg({ sticker: { emoji: ':)' } })).text).toBe('[sticker: :)]')
    expect(logEntryFor(msg({ sticker: {} })).text).toBe('[sticker]')
  })
})

describe('saveObservedPhoto', () => {
  it('saves the largest photo into the inbox', async () => {
    api.files.set('big', { data: Buffer.from('jpegbytes'), filePath: 'photos/1.jpg' })
    const paths = await saveObservedPhoto(msg({ photo: [{ file_id: 'small', file_unique_id: 'usmall', width: 1, height: 1 }, { file_id: 'big', file_unique_id: 'ubig', width: 9, height: 9 }] }), api, join(dir, 'inbox'))
    expect(paths).toEqual([join(dir, 'inbox', 'ubig', 'photo.jpg')])
    expect(await readFile(paths[0]!, 'utf8')).toBe('jpegbytes')
  })
  it('returns nothing for a message without a photo', async () => {
    expect(await saveObservedPhoto(msg({ text: 'hi' }), api, join(dir, 'inbox'))).toEqual([])
    expect(api.callsTo('downloadFile')).toHaveLength(0)
  })
})

describe('parseInbound', () => {
  it('passes DM text through unchanged and logs it', async () => {
    const got = await parseInbound(msg({ text: 'hello' }), options())
    expect(got.text).toBe('hello')
    expect(got.isGroup).toBe(false)
    expect(got.logEntry).toMatchObject({ message_id: '10', user_id: '7', username: 'ann', name: 'Ann', text: 'hello' })
  })

  it('prefixes the sender label and strips the mention in groups', async () => {
    const got = await parseInbound(msg({ text: '@dshbot do it', entities: [{ type: 'mention', offset: 0, length: 7 }] }, 'supergroup'), options())
    expect(got.text).toBe('@ann (Ann): do it')
  })

  it('downloads the largest photo as an image block', async () => {
    api.files.set('big', { data: Buffer.from('jpegbytes'), filePath: 'photos/1.jpg' })
    const got = await parseInbound(msg({ caption: 'look', photo: [{ file_id: 'small', file_unique_id: 'usmall', width: 1, height: 1 }, { file_id: 'big', file_unique_id: 'ubig', width: 9, height: 9 }] }), options())
    expect(got.images).toEqual([{ data: Buffer.from('jpegbytes'), mediaType: 'image/jpeg' }])
    expect(got.text).toBe('look')
    expect(api.callsTo('downloadFile')[0]?.args).toEqual(['big'])
  })

  it('downloads a file with the same unique id only once and refreshes its mtime', async () => {
    api.files.set('doc', { data: Buffer.from('pdf'), filePath: 'documents/x.pdf' })
    api.files.set('big', { data: Buffer.from('jpegbytes'), filePath: 'photos/1.jpg' })
    const media = { document: { file_id: 'doc', file_unique_id: 'udoc', file_name: 'report.pdf' }, photo: [{ file_id: 'big', file_unique_id: 'ubig', width: 9, height: 9 }] }
    const first = await parseInbound(msg(media), options())
    const doc = join(dir, 'inbox', 'udoc', 'report.pdf')
    const old = new Date(Date.now() - 86_400_000)
    await utimes(doc, old, old)
    const second = await parseInbound(msg({ ...media, document: { ...media.document, file_id: 'other-id' }, photo: [{ ...media.photo[0]!, file_id: 'other-photo' }] }), options())
    expect(api.callsTo('downloadFile').map(c => c.args[0])).toEqual(['big', 'doc'])
    expect(second.savedFiles).toEqual(first.savedFiles)
    expect(second.images).toEqual([{ data: Buffer.from('jpegbytes'), mediaType: 'image/jpeg' }])
    expect((await stat(doc)).mtimeMs).toBeGreaterThan(old.getTime())
  })

  it('saves documents, voice and audio into the inbox and annotates the text', async () => {
    api.files.set('doc', { data: Buffer.from('pdf'), filePath: 'documents/x.pdf' })
    api.files.set('v', { data: Buffer.from('ogg'), filePath: 'voice/1.oga' })
    const got = await parseInbound(msg({ text: 'see', document: { file_id: 'doc', file_unique_id: 'udoc', file_name: 'report.pdf' }, voice: { file_id: 'v', file_unique_id: 'uv' } }), options())
    const doc = join(dir, 'inbox', 'udoc', 'report.pdf')
    expect(await readFile(doc, 'utf8')).toBe('pdf')
    expect(got.savedFiles).toHaveLength(2)
    expect(got.text).toBe(`see\n[file: ${doc}]\n[voice: ${got.savedFiles[1]}]`)
    expect(got.savedFiles[1]).toMatch(/\.ogg$/)
    expect(got.logEntry.media).toEqual(got.savedFiles)
  })

  it('annotates stickers and empty messages', async () => {
    expect((await parseInbound(msg({ sticker: { emoji: ':)' } }), options())).text).toBe('[sticker: :)]')
    expect((await parseInbound(msg({}), options())).text).toBe('[empty message]')
  })

  it('prepends quoted reply context and downloads a quoted user photo but not a bot one', async () => {
    api.files.set('q', { data: Buffer.from('img'), filePath: 'photos/q.jpg' })
    const quoted: TelegramMessage = { message_id: 3, date: 1, chat: { id: 5, type: 'private' }, from: { id: 9, is_bot: false, first_name: 'Bob' }, text: 'first line\nsecond', photo: [{ file_id: 'q', file_unique_id: 'uq', width: 1, height: 1 }] }
    const got = await parseInbound(msg({ text: 'reply', reply_to_message: quoted }), options())
    expect(got.text).toBe('> id:9 (Bob): first line\n> second\n> [image]\n\nreply')
    expect(got.images).toHaveLength(1)
    expect(got.logEntry.reply_to).toBe('3')

    const botQuoted: TelegramMessage = { ...quoted, from: { id: 1, is_bot: true, first_name: 'dsh' } }
    const got2 = await parseInbound(msg({ text: 'again', reply_to_message: botQuoted }), options())
    expect(got2.images).toHaveLength(0)
    expect(got2.text.startsWith('> assistant: first line')).toBe(true)
  })

  it('saves a quoted user document, voice or audio into the inbox without logging it as own media', async () => {
    api.files.set('qd', { data: Buffer.from('pdf'), filePath: 'documents/q.pdf' })
    api.files.set('qv', { data: Buffer.from('ogg'), filePath: 'voice/q.oga' })
    const bob = { id: 9, is_bot: false, first_name: 'Bob' }
    const quoted: TelegramMessage = { message_id: 3, date: 1, chat: { id: 5, type: 'private' }, from: bob, document: { file_id: 'qd', file_unique_id: 'uqd', file_name: 'report.pdf' }, voice: { file_id: 'qv', file_unique_id: 'uqv' } }
    const got = await parseInbound(msg({ text: 'what is this for?', reply_to_message: quoted }), options())
    const doc = join(dir, 'inbox', 'uqd', 'report.pdf')
    expect(await readFile(doc, 'utf8')).toBe('pdf')
    expect(got.text).toMatch(new RegExp(`^> id:9 \\(Bob\\): \\[file: ${doc.replace(/[\\.]/g, '\\$&')}\\]\n> \\[voice: .+\\.ogg\\]\n\nwhat is this for\\?$`))
    expect(got.savedFiles).toEqual([])
    expect(got.logEntry.media).toBeUndefined()
  })

  it('does not download a document quoted from the bot', async () => {
    const botQuoted: TelegramMessage = { message_id: 3, date: 1, chat: { id: 5, type: 'private' }, from: { id: 1, is_bot: true, first_name: 'dsh' }, caption: 'answer', document: { file_id: 'bd', file_unique_id: 'ubd', file_name: 'response.md' } }
    const got = await parseInbound(msg({ text: 'more', reply_to_message: botQuoted }), options())
    expect(api.callsTo('downloadFile')).toHaveLength(0)
    expect(got.text).toBe('> assistant: answer\n\nmore')
  })
})

describe('videos', () => {
  const frame = { data: Buffer.from('frame'), mediaType: 'image/jpeg' as const }
  const thumb = { file_id: 't', file_unique_id: 'ut' }
  const clip = { file_id: 'v', file_unique_id: 'uv', duration: 83, file_size: 1000, thumbnail: thumb }
  const video = (frames: typeof frame[] | Error) => {
    const calls: string[] = []
    return { calls, frames: async (path: string) => { calls.push(path); if (frames instanceof Error) throw frames; return frames } }
  }
  beforeEach(() => {
    api.files.set('v', { data: Buffer.from('mp4'), filePath: 'videos/1.mp4' })
    api.files.set('t', { data: Buffer.from('thumb'), filePath: 'thumbs/1.jpg' })
  })

  it('turns a video into ordered stills and keeps the clip in the inbox', async () => {
    const plugin = video([frame, frame])
    const got = await parseInbound(msg({ caption: 'look', video: clip }), { ...options(), video: plugin })
    const path = got.savedFiles[0]!
    expect(dirname(path)).toBe(join(dir, 'inbox', 'uv'))
    expect(plugin.calls).toEqual([path])
    expect(path).toMatch(/\.mp4$/)
    expect(got.images).toEqual([frame, frame])
    expect(got.text).toBe(`look\n[video 1:23, 2 frames in order: ${path}]`)
    expect(got.logEntry.media).toEqual([path])
  })

  it('shows the thumbnail of a quoted gif too large to download', async () => {
    const plugin = video([frame])
    const quoted: TelegramMessage = { message_id: 3, date: 1, chat: { id: 5, type: 'group' }, from: { id: 9, is_bot: false, first_name: 'Bob' }, animation: { ...clip, file_size: 30 * 1024 * 1024 } }
    const got = await parseInbound(msg({ text: 'seen it?', reply_to_message: quoted }), { ...options(), video: plugin })
    expect(plugin.calls).toEqual([])
    expect(api.callsTo('downloadFile').map(c => c.args[0])).toEqual(['t'])
    expect(got.images).toEqual([{ data: Buffer.from('thumb'), mediaType: 'image/jpeg' }])
    expect(got.text).toBe('> id:9 (Bob): [gif 1:23, thumbnail only]\n\nseen it?')
  })

  it('falls back to the thumbnail when frames fail or no video plugin runs', async () => {
    const warnings: string[] = []
    const got = await parseInbound(msg({ video_note: clip }), { ...options(), video: video(new Error('ffmpeg missing')), log: { warn: m => warnings.push(m) } })
    expect(got.text).toBe('[video note 1:23, thumbnail only]')
    expect(warnings[0]).toContain('ffmpeg missing')
    const plain = await parseInbound(msg({ video: { ...clip, thumbnail: undefined } }), options())
    expect(plain.text).toBe('[video 1:23, not viewable]')
  })

  it('logs a bare video with its kind', () => {
    expect(logEntryFor(msg({ video: clip })).text).toBe('[video]')
  })
})

describe('toInbound', () => {
  const deps = () => ({ api, botId: 1, botUsername: 'dshbot', inboxFor: () => join(dir, 'inbox'), log: { warn: () => {} } })
  const mention = [{ type: 'mention', offset: 0, length: 7 }]

  it('drops messages without a sender and from bots', () => {
    expect(toInbound({ ...msg({ text: 'hi' }), from: undefined }, deps())).toBeUndefined()
    expect(toInbound(msg({ text: 'hi', from: { ...ann, is_bot: true } }), deps())).toBeUndefined()
  })

  it('keys the chat, keeps the sender channel-neutral and dates the message', () => {
    expect(toInbound(msg({ text: 'hi' }), deps())).toMatchObject({
      chatKey: 'telegram:5', messageId: '10', sender: { id: '7', name: 'Ann', username: 'ann' }, isGroup: false, addressed: true, at: 1_700_000_000_000,
    })
  })

  it('addresses a group message by mention or reply to the bot only', () => {
    expect(toInbound(msg({ text: 'hello' }, 'supergroup'), deps())!.addressed).toBe(false)
    expect(toInbound(msg({ text: '@dshbot hi', entities: mention }, 'supergroup'), deps())!.addressed).toBe(true)
    expect(toInbound(msg({ caption: '@dshbot hi', caption_entities: mention }, 'supergroup'), deps())!.addressed).toBe(true)
    expect(toInbound(msg({ text: 'yes', reply_to_message: { ...msg({ text: 'q' }), from: { id: 1, is_bot: true, first_name: 'dsh' } } }, 'supergroup'), deps())!.addressed).toBe(true)
  })

  it('normalizes a command addressed to this bot and leaves one for another bot alone', () => {
    expect(toInbound(msg({ text: '/stop@dshbot' }), deps())!.text).toBe('/stop')
    expect(toInbound(msg({ text: '/reset' }), deps())!.text).toBe('/reset')
    expect(toInbound(msg({ text: '/stop@other' }), deps())!.text).toBe('/stop@other')
  })

  it('loads the log line in log mode and the turn text in turn mode', async () => {
    const m = toInbound(msg({ text: 'hi' }), deps())!
    expect(await m.load('log')).toMatchObject({ logEntry: { message_id: '10', text: 'hi' }, text: '', images: [] })
    expect(api.callsTo('setReaction')).toHaveLength(0)
    expect((await m.load('turn')).text).toBe('hi')
  })

  it('acks a message as soon as it is loaded for a turn, and a failed ack only warns', async () => {
    expect((await toInbound(msg({ text: 'hi' }), deps())!.load('turn')).text).toBe('hi')
    expect(api.callsTo('setReaction')[0]!.args).toEqual([5, 10, ACK_REACTION])
    const warns: string[] = []
    api.failNext('setReaction', new Error('reactions off'))
    await toInbound(msg({ text: 'hi' }), { ...deps(), log: { warn: m => warns.push(m) } })!.load('turn')
    expect(warns.some(w => w.includes('reactions off'))).toBe(true)
  })
})
