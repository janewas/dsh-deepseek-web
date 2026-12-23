import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const chatThermo = {
  id: '11111111-1111-4111-8111-111111111111',
  title: '物理化学复习',
  pinned: true,
  current_message_id: 4,
  inserted_at: '2026-12-19T08:00:00.000Z',
  updated_at: '2026-12-20T08:00:00.000Z',
  messages: [
    {
      id: 1,
      parent_id: null,
      role: 'USER',
      status: 'FINISHED',
      inserted_at: '2026-12-19T08:00:01.000Z',
      fragments: [{ type: 'REQUEST', content: '帮我总结热力学第一定律' }],
    },
    {
      id: 2,
      parent_id: 1,
      role: 'ASSISTANT',
      status: 'FINISHED',
      inserted_at: '2026-12-19T08:00:02.000Z',
      fragments: [
        { type: 'THINK', content: '用户想复习热力学第一定律。' },
        { type: 'RESPONSE', content: '热力学第一定律是能量守恒定律在热现象中的表述。' },
        {
          type: 'TOOL_SEARCH',
          queries: ['热力学第一定律'],
          status: 'FINISHED',
          results: [{ url: 'https://example.test/thermo', title: '热力学', snippet: '...' }],
        },
      ],
    },
    {
      id: 3,
      parent_id: 2,
      role: 'USER',
      status: 'FINISHED',
      inserted_at: '2026-12-19T08:01:00.000Z',
      fragments: [
        { type: 'REQUEST', content: '再给我一个公式' },
        {
          type: 'FILE',
          files: [{ id: 'file-1', file_name: '笔记.pdf', file_size: 2048, is_image: false, export_path: null }],
        },
      ],
    },
    {
      id: 4,
      parent_id: 3,
      role: 'ASSISTANT',
      status: 'FINISHED',
      inserted_at: '2026-12-19T08:01:02.000Z',
      fragments: [
        { type: 'RESPONSE', content: '公式为 ΔU = Q + W。' },
        { type: 'READ_LINK', results: [{ url: 'https://example.test/lesson', title: '热力学课程' }] },
      ],
    },
  ],
}

export const chatTravel = {
  id: '22222222-2222-4222-8222-222222222222',
  title: '旅行计划',
  pinned: false,
  current_message_id: 4,
  inserted_at: '2026-12-20T09:00:00.000Z',
  updated_at: '2026-12-21T09:00:00.000Z',
  messages: [
    {
      id: 1,
      parent_id: null,
      role: 'USER',
      status: 'FINISHED',
      inserted_at: '2026-12-20T09:00:01.000Z',
      fragments: [{ type: 'REQUEST', content: '帮我规划杭州两日游' }],
    },
    {
      id: 2,
      parent_id: 1,
      role: 'ASSISTANT',
      status: 'FINISHED',
      inserted_at: '2026-12-20T09:00:02.000Z',
      fragments: [{ type: 'RESPONSE', content: '第一天可以游览西湖。' }],
    },
    {
      id: 3,
      parent_id: 2,
      role: 'USER',
      status: 'FINISHED',
      inserted_at: '2026-12-20T09:01:00.000Z',
      fragments: [{ type: 'REQUEST', content: '第二天呢' }],
    },
    {
      id: 4,
      parent_id: 3,
      role: 'ASSISTANT',
      status: 'FINISHED',
      inserted_at: '2026-12-20T09:01:02.000Z',
      fragments: [{ type: 'RESPONSE', content: '第二天可以去灵隐寺。' }],
    },
    {
      id: 5,
      parent_id: 2,
      role: 'ASSISTANT',
      status: 'FINISHED',
      inserted_at: '2026-12-20T09:02:00.000Z',
      fragments: [{ type: 'RESPONSE', content: '旁支回答：这条消息不在当前分支上。' }],
    },
  ],
}

export function indexRows() {
  return [
    {
      id: chatTravel.id,
      title: chatTravel.title,
      pinned: false,
      message_count: chatTravel.messages.length,
      inserted_at: chatTravel.inserted_at,
      updated_at: chatTravel.updated_at,
    },
    {
      id: chatThermo.id,
      title: chatThermo.title,
      pinned: true,
      message_count: chatThermo.messages.length,
      inserted_at: chatThermo.inserted_at,
      updated_at: chatThermo.updated_at,
    },
    {
      id: '../outside',
      title: '无效条目',
      inserted_at: '2026-12-20T00:00:00.000Z',
      updated_at: '2026-12-20T00:00:00.000Z',
    },
  ]
}

/**
 * Write a small DeepSeek v3 export and ZIP it with the system `zip` tool.
 * @returns {Promise<{ zipPath: string, bytes: Buffer, cleanup: () => Promise<void> }>}
 */
export async function makeExportZip() {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'dsh-deepseek-web-fixture-'))
  const sessions = path.join(directory, 'chat_sessions')
  await fs.mkdir(sessions, { recursive: true })
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ export_format_version: 3 }))
  await fs.writeFile(path.join(directory, 'user.json'), JSON.stringify({ user_id: 'test-user' }))
  await fs.writeFile(path.join(directory, 'chat_session_index.json'), JSON.stringify(indexRows()))
  await fs.writeFile(path.join(sessions, `${chatThermo.id}.json`), JSON.stringify(chatThermo))
  await fs.writeFile(path.join(sessions, `${chatTravel.id}.json`), JSON.stringify(chatTravel))
  const zipPath = path.join(directory, 'export.zip')
  execFileSync('zip', ['-q', '-r', '-Z', 'deflate', zipPath, '.'], { cwd: directory })
  const bytes = await fs.readFile(zipPath)
  return {
    zipPath,
    bytes,
    cleanup: () => fs.rm(directory, { recursive: true, force: true }),
  }
}

export function createFakeContext(account) {
  const tools = new Map()
  const cleanups = []
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    effect(effect) {
      const dispose = effect()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
    get(name) {
      return name === 'deepseekAccount' ? account : undefined
    },
  }
  return { ctx, tools, cleanups }
}
