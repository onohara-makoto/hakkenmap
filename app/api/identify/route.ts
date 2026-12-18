import { NextRequest, NextResponse } from 'next/server'
import { GoogleGenAI } from '@google/genai'
import { createClient } from '@/app/lib/supabase/server'
import { parseHints, buildPrompt } from '@/app/lib/identify/hints'
import { enrichWithInat, type Lineage } from '@/app/lib/identify/inat'
import {
  classify, coarser, normalizeRank, rankFromName,
  type Group, type Rank, type RankInput, type RankedResult,
} from '@/app/lib/identify/rank'

/** rank が genus / family のとき name は属・科の学名、commonName は「〜の仲間」 */
export type IdentifyResult = RankedResult

type GeminiGroup = { scientificName?: unknown; commonName?: unknown }
type GeminiCandidate = {
  commonName?: unknown
  scientificName?: unknown
  confidence?: unknown
  rank?: unknown
  kingdom?: unknown
  genus?: GeminiGroup
  family?: GeminiGroup
  toxicity?: unknown
  poisonousLookalike?: unknown
}
type Parsed = {
  name: string
  commonName: string | null
  score: number
  rank: Rank
  isFungus: boolean
  genus: Group | null
  family: Group | null
  toxic: boolean
  lookalike: boolean
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)

function toGroup(g: GeminiGroup | undefined): Group | null {
  const name = text(g?.scientificName)
  return name ? { name, commonName: text(g?.commonName) } : null
}

function parseCandidate(r: GeminiCandidate): Parsed {
  const name = text(r.scientificName) ?? ''
  const geminiRank = r.rank === 'genus' || r.rank === 'family' ? r.rank : 'species'
  const rank = coarser(geminiRank, rankFromName(name))
  // 属名は学名の1語目と一致するときだけ Gemini の和名を信用する
  const first = name.split(/\s+/)[0] ?? ''
  const g = toGroup(r.genus)
  const genus = rank === 'species' && first
    ? { name: first, commonName: g && g.name.toLowerCase() === first.toLowerCase() ? g.commonName : null }
    : g
  return {
    name,
    commonName: text(r.commonName),
    score: typeof r.confidence === 'number' ? r.confidence : 0,
    rank,
    isFungus: r.kingdom === 'Fungi',
    genus,
    family: toGroup(r.family),
    toxic: r.toxicity === 'deadly' || r.toxicity === 'poisonous',
    lookalike: r.poisonousLookalike === true,
  }
}

/** iNat の分類があれば優先 (rank は粗いほう、属・科は iNat) */
function toRankInput(c: Parsed, lin: Lineage | undefined, nearby: Set<string> | null): RankInput {
  const inatRank = normalizeRank(lin?.rank)
  // rerank で学名が正規化された場合、1語目と合わない属情報は使わない
  const first = c.name.split(/\s+/)[0] ?? ''
  const genus = c.genus && c.rank === 'species' && c.genus.name.toLowerCase() !== first.toLowerCase()
    ? { name: first, commonName: null }
    : c.genus
  return {
    ...c,
    rank: inatRank ? coarser(c.rank, inatRank) : c.rank,
    isFungus: lin?.iconic ? lin.iconic === 'Fungi' : c.isFungus,
    genus: lin?.genus ?? genus,
    family: lin?.family ?? c.family,
    fit: nearby ? nearby.has(c.name.toLowerCase()) : null,
  }
}

type ErrorCode =
  | 'server_misconfigured'
  | 'unauthenticated'
  | 'invalid_image'
  | 'image_too_large'
  | 'rate_limited'
  | 'ai_unavailable'
  | 'ai_error'

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/heic', 'image/webp'])
const MAX_SIZE_BYTES = 8 * 1024 * 1024
const DAILY_LIMIT = 20

function fail(error: string, code: ErrorCode, status: number) {
  return NextResponse.json({ error, code }, { status })
}

export async function POST(request: NextRequest) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return fail('API key not configured', 'server_misconfigured', 500)

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return fail('ログインが必要です', 'unauthenticated', 401)

  const formData = await request.formData()
  const file = formData.get('image') as File | null
  if (!file || file.size === 0) {
    return fail('画像が指定されていません', 'invalid_image', 400)
  }
  if (!ALLOWED_TYPES.has(file.type)) {
    return fail('対応していない画像形式です（JPEG・PNG・HEIC・WebPのみ）', 'invalid_image', 400)
  }
  if (file.size > MAX_SIZE_BYTES) {
    return fail('画像サイズが大きすぎます（8MBまで）', 'image_too_large', 413)
  }

  const { error: usageError } = await supabase.rpc('increment_identify_usage', {
    p_user_id: user.id,
    p_daily_limit: DAILY_LIMIT,
  })
  if (usageError) {
    if (usageError.message.includes('rate_limit_exceeded')) {
      return fail(
        `本日のAI識別の利用上限（${DAILY_LIMIT}回）に達しました。日付が変わるとリセットされます。`,
        'rate_limited',
        429
      )
    }
    console.error('[identify] 利用回数カウントエラー:', usageError.message)
    return fail('識別に失敗しました', 'ai_error', 500)
  }

  const bytes = await file.arrayBuffer()
  const base64 = Buffer.from(bytes).toString('base64')

  const genAI = new GoogleGenAI({ apiKey })

  const hints = parseHints(formData)
  const prompt = buildPrompt(hints)

  let raw: string
  try {
    const result = await genAI.models.generateContent({
      model: 'gemini-3.8-flash',
      config: { responseMimeType: 'application/json' },
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType: file.type || 'image/jpeg', data: base64 } },
          ],
        },
      ],
    })
    raw = result.text ?? ''
  } catch (e) {
    console.error('[Gemini] API呼び出しエラー:', e)
    const message = e instanceof Error ? e.message : String(e)
    const isTransient = /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(message)
    return fail(
      isTransient
        ? 'AI識別サービスが混み合っています。しばらくしてから再試行してください。'
        : 'AI識別に失敗しました',
      isTransient ? 'ai_unavailable' : 'ai_error',
      isTransient ? 503 : 500
    )
  }
  console.log('[Gemini] レスポンス:', raw)

  let parsed: GeminiCandidate[] = []
  try {
    const match = raw.match(/\[[\s\S]*\]/)
    if (match) parsed = JSON.parse(match[0])
    if (!Array.isArray(parsed)) throw new Error('not array')
  } catch {
    console.error('[Gemini] JSON解析エラー:', raw)
    return fail('識別結果の解析に失敗しました', 'ai_error', 500)
  }

  let candidates = parsed.filter((r) => typeof r === 'object' && r !== null).map(parseCandidate)
  let nearby: Set<string> | null = null
  let lineage = new Map<string, Lineage>()

  if (process.env.IDENTIFY_INAT !== 'off' && candidates.length > 0) {
    const fungi = candidates[0].isFungus
    ;({ candidates, nearby, lineage } = await enrichWithInat(candidates, hints, fungi))
  }

  // キノコは条件を満たすときだけ種名、それ以外は属・科の「仲間」に丸める
  const results: IdentifyResult[] = classify(
    candidates.map((c) => toRankInput(c, lineage.get(c.name.toLowerCase()), nearby))
  )

  return NextResponse.json({ results })
}
