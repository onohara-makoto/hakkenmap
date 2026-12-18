export type Rank = 'species' | 'genus' | 'family'
export type Group = { name: string; commonName: string | null }

/** classify の入力 (rerank 後の候補 + 分類・毒・周辺情報) */
export type RankInput = {
  name: string
  commonName: string | null
  score: number
  rank: Rank
  isFungus: boolean
  genus: Group | null
  family: Group | null
  /** Gemini が 毒/猛毒 と申告 */
  toxic: boolean
  /** Gemini が「見た目が似た毒きのこがある」と申告 */
  lookalike: boolean
  /** 周辺・撮影月の観察記録にある。null = 位置なし/取得失敗で判定不能 */
  fit: boolean | null
}

export type RankedResult = {
  name: string
  commonName: string | null
  score: number
  rank: Rank
  /** 毒キノコの可能性あり (種名を出していない理由) */
  caution?: boolean
  /** 属・科に丸めたときの元の候補名 */
  members?: string[]
}

/** キノコの種名を出す最低スコア */
export const SPECIES_MIN_SCORE = 0.7
/** 丸めるときに「同じ仲間か」を比べる候補 = トップのスコアのこの割合以上 */
const CONTENDER_RATIO = 0.5

/**
 * 日本で中毒例の多い種を含む属。1種でも該当すれば種名を出さない (Gemini の申告漏れ対策)。
 * 同属に食用種がある属 (Tricholoma, Russula など) も含む。
 */
const POISONOUS_GENERA = new Set([
  'amanita', 'omphalotus', 'entoloma', 'tricholoma', 'hypholoma', 'galerina', 'lepiota',
  'gyromitra', 'trichoderma', 'podostroma', 'paralepistopsis', 'clitocybe', 'russula',
  'inocybe', 'cortinarius', 'chlorophyllum', 'neoboletus', 'rubroboletus', 'scleroderma',
  'conocybe', 'psilocybe', 'panaeolus', 'gymnopilus', 'pleurocybella', 'ramaria',
  'lactarius', 'pholiota', 'coprinopsis', 'leucocoprinus',
])

const key = (s: string) => s.trim().toLowerCase()

/** 学名の形から階級を推定 (二語以上=種、-aceae=科、一語=属) */
export function rankFromName(name: string): Rank {
  const words = name.trim().split(/\s+/).filter((w) => w && !/^(sp|spp)\.?$/i.test(w))
  if (words.length >= 2) return 'species'
  return /aceae$/i.test(words[0] ?? '') ? 'family' : 'genus'
}

const ORDER: Rank[] = ['species', 'genus', 'family']
/** 粗いほう (安全側) を返す */
export function coarser(a: Rank, b: Rank): Rank {
  return ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b
}

/** iNat の rank 文字列を3段階に寄せる。不明は null */
export function normalizeRank(r: string | null | undefined): Rank | null {
  if (!r) return null
  if (['species', 'subspecies', 'variety', 'form', 'hybrid'].includes(r)) return 'species'
  if (['genus', 'subgenus', 'section', 'subsection', 'complex', 'genushybrid'].includes(r)) return 'genus'
  return 'family'
}

function genusOf(c: RankInput): Group | null {
  if (c.rank === 'family') return null
  if (c.rank === 'genus') return { name: c.name.trim().split(/\s+/)[0], commonName: c.genus?.commonName ?? c.commonName }
  return c.genus
}

function familyOf(c: RankInput): Group | null {
  if (c.rank === 'family') return { name: c.name, commonName: c.commonName }
  return c.family
}

/** 「イグチ科」→「イグチの仲間」。和名が無ければ学名 */
export function groupLabel(g: Group): string {
  const ja = g.commonName?.trim().replace(/(属|科)$/, '')
  return `${ja || g.name}の仲間`
}

function isPoisonous(c: RankInput): boolean {
  const g = genusOf(c)?.name ?? c.name.trim().split(/\s+/)[0]
  return c.toxic || c.lookalike || POISONOUS_GENERA.has(key(g))
}

function sameGroup(cs: RankInput[], pick: (c: RankInput) => Group | null): Group | null {
  const first = pick(cs[0])
  if (!first) return null
  return cs.every((c) => key(pick(c)?.name ?? '') === key(first.name)) ? first : null
}

/**
 * キノコ候補を 種 / 属 / 科 に振り分ける。キノコ以外は rank を付けるだけ。
 * 入力はスコア降順 (rerank 済み) を想定。
 */
export function classify(input: RankInput[], minScore = SPECIES_MIN_SCORE): RankedResult[] {
  const fungi = input.filter((c) => c.isFungus)
  const out: RankedResult[] = input
    .filter((c) => !c.isFungus)
    .map((c) => ({ name: c.name, commonName: c.commonName, score: c.score, rank: c.rank }))
  if (fungi.length === 0) return out

  const toxicRisk = fungi.some(isPoisonous)
  const rest: RankInput[] = []
  for (const c of fungi) {
    const ok = c.rank === 'species' && c.score >= minScore && c.fit === true && !toxicRisk
    if (ok) out.push({ name: c.name, commonName: c.commonName, score: c.score, rank: 'species' })
    else rest.push(c)
  }

  const groups = new Map<string, RankedResult>()
  const add = (c: RankInput, rank: Rank, g: Group | null) => {
    // 属も科も分からない候補は、元の階級のまま (種なら属扱いの学名) にする
    const group = g ?? { name: c.name.trim().split(/\s+/)[0], commonName: null }
    const k = `${rank}:${key(group.name)}`
    const label = c.commonName ?? c.name
    const cur = groups.get(k)
    if (cur) {
      cur.score = Math.min(1, cur.score + c.score)
      if (!cur.members!.includes(label)) cur.members!.push(label)
      return
    }
    groups.set(k, {
      name: group.name,
      commonName: groupLabel(group),
      score: Math.min(1, c.score),
      rank,
      caution: toxicRisk,
      members: [label],
    })
  }

  const addOwn = (c: RankInput) => {
    const g = genusOf(c)
    if (g) add(c, 'genus', g)
    else add(c, 'family', familyOf(c))
  }

  if (rest.length > 0) {
    const top = Math.max(...rest.map((c) => c.score))
    const contenders = rest.filter((c) => c.score >= top * CONTENDER_RATIO)
    const others = rest.filter((c) => !contenders.includes(c))
    const g = sameGroup(contenders, genusOf)
    const f = g ? null : sameGroup(contenders, familyOf)
    for (const c of contenders) {
      if (g) add(c, 'genus', g)
      else if (f) add(c, 'family', f)
      else addOwn(c)
    }
    others.forEach(addOwn)
  }

  out.push(...groups.values())
  return out.sort((a, b) => b.score - a.score)
}
