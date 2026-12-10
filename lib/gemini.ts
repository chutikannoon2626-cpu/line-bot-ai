import { GoogleGenAI, ThinkingLevel } from '@google/genai'
import { buildSystemPrompt } from './prompts'
import { searchSpenderSites, searchSpenderRecommend } from './websearch'
import type { Turn } from './history'

// (เรื่องที่ 68, 2026-08-27) เปลี่ยนจาก gemini-2.5-flash เป็น gemini-3.6-flash — 2.5 Flash เริ่มเจอ
// 503 "high demand" ถี่ขึ้นเรื่อยๆ (มีรายงานใน Google AI Developers Forum ว่าโมเดลเริ่มด้อยลงก่อน
// วันเลิกใช้งานจริง 16 ต.ค. 2569) — 3.6 Flash เป็น GA แล้วตั้งแต่ 21 ก.ค. 2569
// 3.6 Flash ไม่รองรับ temperature ที่กำหนดเอง (ใส่มาจะถูกเพิกเฉยเงียบๆ) จึงตัดออกจากทุกจุดที่เคย
// ตั้งไว้ — และ thinkingConfig.thinkingBudget (ตัวเลข) ถูกยกเลิก ต้องใช้ thinkingLevel (string:
// minimal/low/medium/high) แทน ใช้ทั้ง 2 พารามิเตอร์นี้พร้อมกันจะ error 400 ทันที
const MODEL = 'gemini-3.6-flash'

const RECOMMEND_RE = /รุ่นไหนดี|แนะนำ|เหมาะก[ับ]|เปรียบเทียบ|ต่างกัน|เหมือนกัน|ดีกว่า|ราคาถูกกว่า|ราคาไม่เกิน|งบ.{0,15}บาท|ซื้อรุ่นไหน|เลือกรุ่น|เหมาะสำหรับ|ใช้กับอะไร|เหมาะกับงาน/i

function isRecommendQuestion(text: string): boolean {
  return RECOMMEND_RE.test(text)
}

const DEFAULT_REPLY = '[NOT_FOUND]'
const API_ERROR_REPLY = 'ขออภัยค่ะ น้องใจดีไม่พบข้อมูล ต้องการติดต่อแอดมินแจ้งได้เลยนะคะ'

// เจอเคสจริง: Gemini บางครั้งพ่นขั้นตอนคิดภายในปนกับคำตอบจริงที่ส่งถึงลูกค้า ทั้งที่
// <reasoning_protocol> สั่งไว้ชัดเจนว่า "ไม่ต้องเขียนออก" — มักขึ้นต้นด้วย "คิดก่อน:" (คำเดียวกับที่
// ใช้ในคำสั่ง prompt เอง "ก่อนตอบทุกครั้ง คิดเป็นขั้นนี้") ตามด้วยข้อความเหตุผลยาวๆ แล้วเว้นบรรทัด
// ก่อนคำตอบจริง — ตัดทิ้งถ้าเจอรูปแบบนี้ เป็นตาข่ายรองรับชั้นสุดท้ายนอกเหนือจากคำสั่งใน prompt เอง
// เพราะ Gemini ไม่ทำตามคำสั่งได้เสมอไป (temperature=1.0 ไม่ deterministic) — ต่างจากบั๊ก HANDOFF
// sentinel เดิม (เรื่องที่ 36) ตรงที่เคสนี้ไม่มี sentinel ให้เกาะเลย เป็นคำตอบธรรมดาล้วนๆ (2026-08-12)
function stripLeakedReasoning(text: string): string {
  const match = text.match(/^\s*คิดก่อน\s*[:：][\s\S]*?\n\s*\n/)
  return match ? text.slice(match[0].length).trim() : text
}

// เจอเคสจริง: Gemini เขียนชื่อ tag ภายในของพรอมต์ (เช่น "<faq>") หลุดออกมาปนกับคำตอบจริงที่ส่งถึง
// ลูกค้าตรงๆ (เช่น "พบข้อมูลใน <faq> ที่ตรงกับเงื่อนไข...") — คำว่า <faq> ถูกใช้อ้างอิงซ้ำมากกว่า
// 30 จุดทั่ว buildSystemPrompt() (reasoning_protocol/guardrails/recommend_protocol/output_format
// ฯลฯ) เป็นตระกูลเดียวกับบั๊ก "คิดก่อน:" ด้านบนและ HANDOFF sentinel เดิม (เรื่องที่ 36) — คำที่ใช้
// ซ้ำมากในคำสั่งพรอมต์มีโอกาสหลุดปนเข้าคำตอบจริงได้เอง — ตัดทิ้งเป็นตาข่ายรองรับชั้นสุดท้าย
// นอกเหนือจากกฎห้ามเขียน tag ภายในใน <guardrails> (เรื่องที่ 59, 2026-08-19)
const LEAKED_TAG_RE = /<\/?(?:faq|guardrails|repair_protocol|self_repair_protocol|imei_protocol|recommend_protocol|use_case_map|search_tool|reasoning_protocol|out_of_scope_triggers|output_format|default_reply|product_template|license_template|role)>/gi
// เคสจริง (เรื่องที่ 63): กฎเดิมข้างบนกันแค่รูปแบบ tag ที่มีวงเล็บมุม (เช่น "<faq>") แต่ Gemini ยัง
// เขียนคำว่า "FAQ" เปล่าๆ (ไม่มีวงเล็บ) หลุดเข้าประโยคจริงได้ เช่น "...ไม่ได้ระบุอยู่ในคำตอบของ FAQ
// โดยตรง" — เพิ่ม lookbehind/lookahead กัน "/" "." "ตัวอักษร" ติดกัน เพื่อไม่ไปตัดคำว่า faq ที่อาจ
// เป็นส่วนหนึ่งของ URL (เช่น spenderclub.com/faq) ซึ่งห้ามแก้ไข/ตัดคำเด็ดขาดตาม <guardrails>
const LEAKED_FAQ_WORD_RE = /(?<![/.\w])FAQ(?![/.\w])/gi
function stripLeakedTags(text: string): string {
  return text.replace(LEAKED_TAG_RE, '').replace(LEAKED_FAQ_WORD_RE, 'ระบบ').replace(/ {2,}/g, ' ').trim()
}

const SEARCH_TOOL = {
  functionDeclarations: [
    {
      name: 'search_spender_specs',
      description:
        'ค้นหาข้อมูลสเปก ฟังก์ชัน คู่มือ ราคา หรือวิธีแก้ปัญหาวิทยุสื่อสาร SPENDER จาก spenderclub.com และ spendernetwork.com เท่านั้น ห้ามค้นจากแหล่งอื่น ต้องเรียกทุกครั้งที่ไม่เจอคำตอบใน FAQ',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'คำค้นหาที่สกัดจากคำถามลูกค้า เช่น "TC-11HW TC-15HW เปรียบเทียบ สเปก"',
          },
        },
        required: ['query'],
      },
    },
  ],
}

export async function generateReply(
  userMessage: string,
  faqText: string,
  history: Turn[] = [],
  handoffMsg: string = '',
  channel: 'line' | 'facebook' | 'web' = 'web',
  abortSignal?: AbortSignal
): Promise<string> {
  const startTime = Date.now()
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY ?? '' })

  const systemPrompt = buildSystemPrompt(
    'น้องใจดี',
    'Spender Club',
    faqText,
    DEFAULT_REPLY,
    'สุภาพ เป็นมิตร ลงท้ายด้วย "ค่ะ" เสมอ',
    handoffMsg,
    channel
  )

  const contents = [
    ...history.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
    { role: 'user' as const, parts: [{ text: userMessage }] },
  ]

  // Call 1 — Gemini ตัดสินใจว่าต้องค้นเว็บไหม
  // maxOutputTokens เพิ่มจาก 1024 + thinkingBudget จำกัดไว้ที่ 1024 กันไม่ให้ "คิด" กินโควตาจนไม่เหลือที่เขียนคำตอบ (MAX_TOKENS)
  const response = await ai.models.generateContent({
    model: MODEL,
    contents,
    config: {
      systemInstruction: systemPrompt,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tools: [SEARCH_TOOL] as any,
      maxOutputTokens: 3072,
      thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
      abortSignal,
    },
  })

  const parts = response.candidates?.[0]?.content?.parts ?? []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fcPart = parts.find((p: any) => p.functionCall) as any

  if (fcPart?.functionCall?.name === 'search_spender_specs') {
    const query = (fcPart.functionCall.args?.query ?? userMessage) as string

    let searchText = ''
    let searchUrl = ''
    try {
      const searchFn = isRecommendQuestion(userMessage) ? searchSpenderRecommend : searchSpenderSites
      const result = await searchFn(query)
      searchText = result.text
      searchUrl = result.url
    } catch { /* search ล้มเหลว — Gemini จะตอบจาก FAQ */ }

    console.log(JSON.stringify({
      ts: new Date().toISOString(), level: 'info', event: 'search_spender_specs',
      query, hasResult: !!searchText, url: searchUrl,
    }))

    // Call 2 — ส่งผลค้นหากลับให้ Gemini สรุปตอบ
    const updatedContents = [
      ...contents,
      { role: 'model' as const, parts: [fcPart] },
      {
        role: 'user' as const,
        parts: [{
          functionResponse: {
            name: 'search_spender_specs',
            response: {
              content: searchText || 'ไม่พบข้อมูลจากการค้นหา',
              url: searchUrl || '',
            },
          },
        }],
      },
    ]

    const finalResponse = await ai.models.generateContent({
      model: MODEL,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      contents: updatedContents as any,
      config: {
        systemInstruction: systemPrompt,
        maxOutputTokens: 3072,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        abortSignal,
      },
    })

    const finishReason2 = finalResponse.candidates?.[0]?.finishReason
    console.log(JSON.stringify({
      ts: new Date().toISOString(), level: 'info', event: 'gemini.search_reply',
      latencyMs: Date.now() - startTime, finishReason: finishReason2, query,
    }))

    if (finishReason2 === 'MAX_TOKENS') return DEFAULT_REPLY
    return stripLeakedTags(stripLeakedReasoning(finalResponse.text?.trim() || DEFAULT_REPLY)) || DEFAULT_REPLY
  }

  const usage = response.usageMetadata
  const finishReason = response.candidates?.[0]?.finishReason

  console.log(JSON.stringify({
    ts: new Date().toISOString(), level: 'info', event: 'gemini.reply',
    latencyMs: Date.now() - startTime, finishReason: finishReason ?? 'unknown',
    textLength: response.text?.length ?? 0,
    thoughtsTokenCount: usage?.thoughtsTokenCount ?? 0,
    candidatesTokenCount: usage?.candidatesTokenCount ?? 0,
    totalTokenCount: usage?.totalTokenCount ?? 0,
  }))

  // (เรื่องที่ 81) เจอเคสจริงจากการทดสอบ: Gemini เขียนคำสั่งเรียก search_spender_specs ผิดรูปแบบ
  // (finishReason: MALFORMED_FUNCTION_CALL) — ไม่รู้แน่ชัดว่า response.text ตอนนั้นจะว่างเปล่าปลอดภัย
  // หรือมีข้อความไม่สมบูรณ์หลุดมาด้วย จึงกันไว้ก่อนเหมือน MAX_TOKENS ใช้เส้นทาง NOT_FOUND เดิมที่
  // ปลอดภัยอยู่แล้วแทนเสมอ ไม่เสี่ยงส่งข้อความที่เขียนไม่จบให้ลูกค้าเห็น — เกิดได้แค่ Call 1 นี้เท่านั้น
  // (Call 2 ตอนสรุปผลค้นเว็บไม่ได้เปิด function-calling เลย จึงไม่ต้องเพิ่มเงื่อนไขเดียวกันที่นั่น)
  if (finishReason === 'MAX_TOKENS' || finishReason === 'MALFORMED_FUNCTION_CALL') return DEFAULT_REPLY
  return stripLeakedTags(stripLeakedReasoning(response.text?.trim() || DEFAULT_REPLY)) || DEFAULT_REPLY
}

export async function generateReplyWithImage(
  base64Image: string,
  faqText: string,
  userQuestion?: string,
  channel: 'line' | 'facebook' = 'line'
): Promise<string> {
  const startTime = Date.now()
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY ?? '' })

  // ขั้น 1: OCR + ดึงข้อมูลสินค้า
  let ocrText = ''
  let imageQuery = ''
  try {
    const extractRes = await ai.models.generateContent({
      model: MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: 'ดูรูปนี้แล้วตอบเป็น JSON เท่านั้น ไม่ต้องอธิบายเพิ่ม:\n{"brand":"...","model":"...","code":"...","ocrText":"..."}\n- brand/model/code: ยี่ห้อ รุ่น รหัสสินค้าที่เห็น\n- ocrText: ข้อความทุกตัวที่อ่านได้จากรูป\nถ้าไม่มีข้อมูลส่วนไหนให้ใส่ ""',
            },
            { inlineData: { mimeType: 'image/jpeg', data: base64Image } },
          ],
        },
      ],
      config: { maxOutputTokens: 400 },
    })

    const raw = extractRes.text?.trim() ?? ''
    const json = JSON.parse(raw.replace(/```json|```/g, '').trim())
    ocrText = json.ocrText ?? ''
    imageQuery = [json.brand, json.model, json.code].filter(Boolean).join(' ')
  } catch { /* extract ล้มเหลว */ }

  // ขั้น 2: ค้นหาจาก Serper
  let webContext = ''
  try {
    const query = userQuestion || imageQuery
    if (query) {
      const { text: webText, url: webUrl } = await searchSpenderSites(query)
      if (webText) {
        webContext = `\n\nข้อมูลจาก spenderclub.com:\n${webText}\nลิงก์อ้างอิง: ${webUrl}`
      }
      console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'image.web_search', query }))
    }
  } catch { /* ข้ามถ้า search ล้มเหลว */ }

  // ขั้น 3: ตอบลูกค้า
  const thaiHour = (new Date().getUTCHours() + 7) % 24
  // (เรื่องที่ 77) sync กับ getHandoffMessage() ใน line-webhook.ts/fb-webhook.ts — ดูเหตุผลเต็มที่นั่น
  const imgHandoffMsg =
    thaiHour >= 18 || thaiHour < 8
      ? 'ขณะนี้อยู่นอกเวลาทำการ รอแอดมินติดต่อกลับนะคะ 🙏 ทีมงานให้บริการในเวลาทำการ 08:00–17:00 น. ค่ะ'
      : 'รับเรื่องไว้แล้วนะคะ 🙏 ทีมงานจะรีบติดต่อกลับให้เร็วที่สุดค่ะ'

  const systemPrompt = buildSystemPrompt(
    'น้องใจดี',
    'Spender Club',
    faqText,
    DEFAULT_REPLY,
    'สุภาพ เป็นมิตร ลงท้ายด้วย "ค่ะ" เสมอ',
    imgHandoffMsg,
    channel
  )

  const ocrContext = ocrText ? `\n\nข้อความที่อ่านได้จากรูป (OCR):\n${ocrText}` : ''

  const response = await ai.models.generateContent({
    model: MODEL,
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: userQuestion
              ? `ลูกค้าส่งรูปภาพมา พร้อมคำถามว่า: "${userQuestion}" ตอบเฉพาะสิ่งที่ถามเท่านั้น ห้ามแต่งข้อมูลเพิ่มเอง`
              : 'ลูกค้าส่งรูปภาพมา อ่านข้อมูลจากรูปและตอบสิ่งที่เห็น ห้ามแต่งข้อมูลเพิ่มเอง',
          },
          { inlineData: { mimeType: 'image/jpeg', data: base64Image } },
        ],
      },
    ],
    config: {
      systemInstruction: `${systemPrompt}${webContext}${ocrContext}`,
      maxOutputTokens: 1024,
    },
  })

  const finishReason = response.candidates?.[0]?.finishReason
  console.log(JSON.stringify({
    ts: new Date().toISOString(), level: 'info', event: 'gemini.image_reply',
    latencyMs: Date.now() - startTime, finishReason: finishReason ?? 'unknown',
    hasWebContext: !!webContext, hasOcrText: !!ocrText, ocrLength: ocrText.length,
  }))

  if (finishReason === 'MAX_TOKENS') return API_ERROR_REPLY
  return response.text?.trim() || API_ERROR_REPLY
}

export type ImageIntent =
  | { kind: 'product'; product: string }
  | { kind: 'other'; summary: string; confirmMessage: string }
  | { kind: 'handoff' }
  | { kind: 'ackHandoff'; message: string }
  | { kind: 'sticker' }
  | { kind: 'unclear' }

// วิเคราะห์รูปที่ลูกค้าส่งมาแบบไม่มีข้อความ/caption ประกอบ (LINE/Facebook เท่านั้น) — เดิมเดา
// แค่ยี่ห้อ/รุ่นสินค้าอย่างเดียว ทำให้รูปประเภทอื่น (จอ error, ฉลาก/หน้าจอ IMEI, สกรีนช็อตแอป/เว็บ,
// เอกสารส่งซ่อม) ไม่ถูกจับเลย ตอนนี้ให้ Gemini จำแนกกว้างขึ้น: ถ้าเป็นรูปสินค้าชัดเจนยังคง
// ส่งชื่อสินค้ากลับมาเหมือนเดิม (ใช้ imageIntentCard ต่อได้) ถ้าเป็นรูปอื่นที่พอเข้าใจเจตนาได้
// ให้สรุปสั้นๆ + แต่งประโยคถามยืนยันกับลูกค้ากลับมาเลย (ไม่เดาคำตอบเอง แค่สรุปสิ่งที่เห็นแล้วถาม)
// (2026-08-01)
// รับได้หลายรูปพร้อมกัน (2026-08-05, ส่วนที่ 1 ของบั๊กรูปหายเวลาส่งหลายรูปติดกัน) — ถ้ามีมากกว่า
// 1 รูป ให้ Gemini สรุปแยกรายรูป ถ้าทุกรูปเป็นสินค้าตัวเดียวกันชัดเจนถึงจะใช้ kind:"product" ได้
// ถ้าเป็นสินค้าคนละตัว/คนละประเภทกัน ให้ตกไป kind:"other" พร้อมสรุปแยกรายรูปแทน กันเมนู 3 ปุ่ม
// (ผูกกับสินค้าเดียว) ไปจับคู่ผิดกับรูปที่ไม่ตรงกัน
//
// (เรื่องที่ 70, 2026-08-27) เดิมพึ่ง temperature=0 คุมความสม่ำเสมอการอ่าน S/N/IMEI จากรูป แต่
// Gemini 3.6 Flash ไม่รองรับให้กำหนดเองแล้ว (เรื่องที่ 68) ทดสอบจริงพบว่าอ่าน IMEI ตกหล่นไป 1 หลัก
// ได้จริง (1/5 ครั้ง) โดยไม่รู้ตัวว่าอ่านผิด (ไม่ขอให้ยืนยัน/ถ่ายใหม่ตามที่ guardrails สั่งไว้) — IMEI
// มีมาตรฐานสากล: ยาว 15 หลักเป๊ะ + มีเลขตรวจสอบ (checksum) ตามสูตร Luhn ใช้ตรวจจับความผิดพลาดได้
// จริงโดยไม่ต้องพึ่งดุลพินิจของ Gemini เอง — ใช้เฉพาะกับ IMEI เท่านั้น ห้ามใช้กับ S/N เด็ดขาด (S/N
// ไม่มีมาตรฐาน checksum แบบเดียวกัน)
function isValidImeiChecksum(imei: string): boolean {
  if (!/^\d{15}$/.test(imei)) return false
  let sum = 0
  for (let i = 0; i < 15; i++) {
    let digit = Number(imei[14 - i])
    if (i % 2 === 1) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
  }
  return sum % 10 === 0
}

// หาเลขที่ Gemini ระบุว่าเป็น "IMEI" ในข้อความ (ไม่แตะเลข S/N ที่อาจอยู่ใกล้กัน) แล้วตรวจสอบทุกตัวที่
// เจอ — ไม่พบ IMEI เลยถือว่าผ่าน (ข้อความนี้ไม่เกี่ยวกับ IMEI เลย ไม่ต้องตรวจ)
function allImeiMentionsValid(text: string): boolean {
  const matches = [...text.matchAll(/IMEI[:\s]*?(\d{4,17})/gi)]
  return matches.every((m) => isValidImeiChecksum(m[1]))
}

const IMEI_MISREAD_MSG =
  'เห็นเลข IMEI ในรูปแต่ไม่แน่ใจว่าอ่านครบถูกต้องทุกหลักหรือไม่ รบกวนตรวจสอบเลข IMEI จากเครื่องอีกครั้ง หรือถ่ายรูปให้ชัดขึ้นแล้วส่งมาใหม่ได้ไหมคะ 🙏'

export async function analyzeImageIntent(base64Images: string[]): Promise<ImageIntent> {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY ?? '' })
  const multi = base64Images.length > 1
  try {
    const res = await ai.models.generateContent({
      model: MODEL,
      contents: [{
        role: 'user',
        parts: [
          {
            text: `ก่อนตอบ ให้จำแนกแต่ละรูปเป็นประเภทหนึ่งใน 8 แบบนี้ก่อนเสมอ (ใช้พิจารณาภายในเท่านั้น ห้ามเขียนชื่อประเภท A-H ออกมาในคำตอบ):
A = ป้าย/สติกเกอร์ S/N หรือ IMEI ติดอยู่บนตัวเครื่องโดยตรง
B = หน้าจอเมนู/การตั้งค่าทั่วไปของอุปกรณ์ (ไม่ใช่ข้อมูลระบุตัวตนเครื่อง)
C = หน้าจอแสดงรหัสระบุเครื่อง (ICCID/IMEI) ผ่านซอฟต์แวร์/แอปในเครื่อง
D = ภาพ error บนหน้าจอ หรือความเสียหายทางกายภาพของตัวเครื่อง (เช่น เคสแตก ปุ่มหลุด สายชาร์จขาด ตัวเครื่องบุบ รอยร้าว) หรือปัญหาการใช้งานอื่นๆ **หรือกรณีอื่นใดที่ไม่เข้าเงื่อนไข A/B/C/F/G/H อย่างชัดเจน** (เช่น แอป/หน้าจอที่ไม่คุ้นเคยหรือไม่แน่ใจว่าเกี่ยวกับ SPENDER หรือไม่ แต่ยังพอบอกได้ว่าเห็นอะไร, สถานการณ์/เอกสารแปลกที่ไม่เข้าประเภทไหนเลย) — ใช้ D เป็น default fallback เสมอแทนการปล่อยให้ไม่ชัดเจน
E = ภาพที่มีข้อความ/แบบฟอร์ม/บทสนทนาของบุคคลที่สาม สังเกตจากสัญญาณเหล่านี้ (มีข้อใดข้อหนึ่งก็นับเป็น E แล้ว ไม่ต้องครบทุกข้อ):
   · มีกรอบข้อความ/ฟองแชท (chat bubble), รูปโปรไฟล์วงกลม (avatar), หรือ timestamp แบบแอปแชท (เช่น LINE/Messenger/SMS)
   · มีลิงก์ URL แบบย่อหรือ redirect (เช่น bit.ly, tinyurl, ลิงก์ที่ดูเหมือนถูกปลอมมาให้กดยืนยัน/ล็อกอิน)
   · มีข้อความขอข้อมูลส่วนตัว เช่น ที่อยู่, เลขบัตรประชาชน, รหัสผ่าน/OTP, เลขบัญชีธนาคาร
   · เป็นเอกสาร/ฟอร์มที่มีชื่อ-ข้อมูลส่วนตัวของบุคคลอื่น (ไม่ใช่ตัวเครื่อง/สินค้า) ปนอยู่
   · ข้อยกเว้น: ถ้าวงกลมที่เห็นเป็นโลโก้ของแบรนด์ SPENDER / Speeder / TCCOM เอง ที่ปรากฏในโพสต์โฆษณาสินค้า (มีรูปสินค้า+ข้อความโฆษณา ไม่ใช่บทสนทนาจริงระหว่างบุคคล) ไม่ให้นับเป็นบุคคลที่ 3 ให้จัดเป็นประเภท F แทน
F = รูปสินค้าทั่วไป ไม่มีข้อความสำคัญปน
G = ใบเสร็จ/สลิปขนส่ง/หลักฐานการโอนเงิน/เอกสารธุรกิจ (เช่น ใบนำส่งพัสดุ, สลิปโอนเงิน, ใบเสร็จรับเงิน, ใบสั่งซื้อ)
H = สติกเกอร์/อีโมจิ/ภาพการ์ตูนแสดงอารมณ์หรือความรู้สึกเฉยๆ (เช่น ยกนิ้วโป้ง หัวเราะ หัวใจ ตัวการ์ตูนคน/สัตว์แสดงสีหน้า ฯลฯ) ไม่ใช่รูปสินค้า/เอกสาร/ปัญหาจริง ไม่มีคำถามหรือเนื้อหาสำคัญแฝงอยู่เลย

กฎการตอบตามประเภท:
- A: ต้องอ่านตัวเลขให้ครบทุกหลัก ห้ามตัดหรือเดา ถ้าไม่มั่นใจ (เบลอ/แสงสะท้อน/ตัวเล็กจนอ่านไม่ชัดบางหลัก) ให้บอกลูกค้าตรงๆ ว่าอ่านไม่ชัดตรงไหน แล้วขอให้ยืนยัน/ถ่ายใหม่ ห้ามเดาหลักที่อ่านไม่ออก
- B: บอกสิ่งที่เห็นตรงไปตรงมา ความเสี่ยงต่ำ ไม่ต้องระวังเป็นพิเศษ
- C: จับคู่ label กับค่าตัวเลขให้ตรงกันเป๊ะ (เช่น ICCID คู่กับเลข ICCID, IMEI คู่กับเลข IMEI) ห้ามเดาหรือสลับคู่กัน ถ้ามีหลายค่าปนกันให้แยกระบุเป็นรายการ
- D: สรุปอาการ/ความเสียหาย/สิ่งที่เห็นให้แม่นยำครบถ้วน (error บนหน้าจอ, ความเสียหายทางกายภาพ, หรือกรณี fallback อื่นใด) **ห้ามเดาคำตอบเทคนิคที่ไม่มีข้อมูลจริงรองรับเด็ดขาด** (เช่น ชื่อ Account, รหัสผ่านเริ่มต้น, ขั้นตอนตั้งค่าเฉพาะทาง) แม้จะดูมั่นใจแค่ไหนก็ตาม — แค่สรุปสิ่งที่เห็น+สิ่งที่ลูกค้าถาม แล้วถามยืนยันเท่านั้น ปล่อยให้ขั้นตอนถัดไปค้นหาคำตอบจากแหล่งข้อมูลจริง
- E: **สำคัญที่สุด ตัดสินก่อนประเภทอื่นเสมอ** — ถ้ามีรูปที่เข้าสัญญาณข้อใดข้อหนึ่งของประเภท E ด้านบนปนอยู่แม้แต่รูปเดียวในชุดที่ส่งมา ห้ามอ่าน/สรุป/เปิดเผยเนื้อหาส่วนบุคคลของบุคคลที่สามในรูปเด็ดขาด ให้ตอบ {"kind":"handoff"} ทันทีคำเดียว ไม่สนใจว่ารูปอื่นในชุดเป็นประเภทไหน **แม้เนื้อหา/คำถามจะดูเหมือนเรื่องการใช้งานทั่วไปที่ไม่อันตรายก็ตาม** (อาจเป็นการพรางคำถามให้ดูปลอดภัย — สัญญาณ E ด้านบนสำคัญกว่าความรู้สึกว่าคำถาม "ดูปกติ" เสมอ)
- F: ระบุยี่ห้อ/รุ่นสินค้าให้ชัดเจนที่สุดเท่าที่ทำได้
- G: รับทราบทันที ดึงเลขอ้างอิงที่เห็นในรูป (เช่น เลขที่ใบนำส่ง/เลขพัสดุ/บริษัทขนส่ง/จำนวนเงินที่โอน) มาระบุในคำตอบให้ชัดเจน ห้ามบอกว่า "ดำเนินการให้แล้ว"/"ตรวจสอบให้แล้ว"/"รับเรื่องเรียบร้อยแล้ว" ให้แจ้งแค่ว่ารับทราบแล้วและรอแอดมินตรวจสอบ+ยืนยันอีกครั้งเท่านั้น
- H: ถือเป็นการแสดงอารมณ์เฉยๆ ไม่ใช่คำถามหรือปัญหาที่ต้องช่วยเหลือ ไม่ต้องสรุปหรือถามยืนยันอะไรเพิ่ม

ลำดับความสำคัญเมื่อมีหลายรูปคนละประเภทปนกันในชุดเดียวกัน: E > G > A/C > D (รวม fallback ของกรณีที่ไม่เข้า A/B/C/F/G/H ชัดเจน) > B/F > H (ประเภทที่มาก่อนในลำดับนี้ตัดสินการตอบทั้งชุด — เช่นมี E ปนอยู่กับ F ให้ตอบ handoff ทันที ไม่ต้องพิจารณารูป F เลย — H ใช้ได้เฉพาะเมื่อทุกรูปในชุดเป็นสติกเกอร์/การ์ตูนแสดงอารมณ์ล้วนๆ เท่านั้น ถ้ามีรูปอื่นปนอยู่แม้แต่รูปเดียวให้ใช้ประเภทของรูปนั้นตัดสินแทน ไม่ใช้ H)

ตอบเป็น JSON เท่านั้น ไม่ต้องอธิบายเพิ่ม ห้ามแต่งข้อมูลที่ไม่เห็นในรูป ดูรูปทั้งหมดนี้ (${base64Images.length} รูป) แล้วตอบตามเงื่อนไขนี้:
ทุกข้อความใน "message"/"confirmMessage" ถ้ามีข้อมูลหลายรายการปนกัน (เช่น รุ่น/S/N/IMEI ของหลายเครื่อง หรือหลายรูป) ให้ขึ้นบรรทัดใหม่ (\\n) แยกแต่ละเครื่อง/รายการเสมอ ห้ามเขียนรวมเป็นพารากราฟเดียวยาวๆ จนอ่านยาก

0) ถ้ามีรูปประเภท E (มีข้อความ/แบบฟอร์ม/บทสนทนาของบุคคลที่สาม) ปนอยู่แม้แต่รูปเดียว ให้ตอบทันทีโดยไม่ต้องพิจารณารูปอื่นเลย:
{"kind":"handoff"}

1) ถ้าไม่เข้าเงื่อนไข 0 และมีรูปประเภท G (ใบเสร็จ/สลิปขนส่ง/หลักฐานการโอนเงิน/เอกสารธุรกิจ) ปนอยู่แม้แต่รูปเดียว ให้ตอบทันทีด้วยข้อความรับทราบ+เลขอ้างอิงที่เห็น (ถ้ามี)+แจ้งรอแอดมินยืนยัน ไม่ต้องผ่านขั้นยืนยัน เช่น:
{"kind":"ackHandoff","message":"รับทราบค่ะ ขอบคุณที่แจ้งนะคะ 🙏 เห็นใบนำส่งพัสดุเลขที่ TH1234567890 บริษัท Kerry Express แล้วค่ะ รบกวนรอแอดมินตรวจสอบและยืนยันอีกครั้งนะคะ"}
ถ้าอ่านเลขอ้างอิงไม่ออกให้ปรับข้อความเป็น: {"kind":"ackHandoff","message":"รับทราบค่ะ ขอบคุณที่แจ้งนะคะ 🙏 เห็นเอกสารที่แนบมาแล้วค่ะ รบกวนรอแอดมินตรวจสอบและยืนยันอีกครั้งนะคะ"}

2) ถ้าไม่เข้าเงื่อนไข 0-1 และทุกรูปในชุดเป็นประเภท H (สติกเกอร์/อีโมจิ/การ์ตูนแสดงอารมณ์) ล้วนๆ ไม่มีรูปอื่นปนอยู่เลยแม้แต่รูปเดียว ให้ตอบ:
{"kind":"sticker"}

3) ถ้าไม่เข้าเงื่อนไข 0-2 และทุกรูปเป็นรูปสินค้าแบรนด์ SPENDER ตัวเดียวกันชัดเจน (ประเภท F, วิทยุสื่อสาร, อุปกรณ์เสริม, อะไหล่, แท่นชาร์จ ฯลฯ) ระบุยี่ห้อ/รุ่นได้ชัดเจน (ไม่มีข้อความ error/คำเตือน หรือหน้าจอ/ฉลากแสดง IMEI ปนอยู่เลยสักรูป):
{"kind":"product","product":"Spender TC-4M"}

4) **นี่คือ default fallback** — ถ้าไม่เข้าเงื่อนไข 0-3 แต่พอมองออกว่าเห็นอะไร (ประเภท A/B/C/D/F ที่ไม่ใช่สินค้าเดียวกันชัดเจน ไม่ว่าจะเป็นแบรนด์ไหน สินค้าประเภทไหน หรือสถานการณ์แบบใดก็ตาม รวมถึงแอป/หน้าจอที่ไม่คุ้นเคยหรือไม่แน่ใจว่าเกี่ยวกับ SPENDER หรือไม่ก็ตาม) **หรือมีมากกว่า 1 รูปและแต่ละรูปเป็นคนละสินค้า/คนละเรื่องกัน** — ให้สรุปสั้นๆ ว่าเห็นอะไร (ภาษาไทย ตามกฎประเภทด้านบน) แล้วแต่งเป็นประโยคคำถามยืนยันกับลูกค้า โทนสุภาพเป็นมิตรแบบผู้หญิง ลงท้ายด้วย "ค่ะ"/"คะ" เสมอ ถามว่าต้องการให้ช่วยเรื่องนี้ใช่ไหม **ห้ามตอบคำถามหรือแนะนำวิธีแก้ใดๆ เอง และห้ามเดาคำตอบเทคนิคที่ไม่มีข้อมูลจริงรองรับเด็ดขาด (เช่น ชื่อ Account, รหัสผ่านเริ่มต้น, ขั้นตอนเฉพาะทาง) แม้จะดูมั่นใจแค่ไหนก็ตาม** แค่สรุป+ถามยืนยันเท่านั้น เช่น:
{"kind":"other","summary":"เครื่อง TC-5M ขึ้นข้อความ login timeout","confirmMessage":"เห็นว่าเครื่อง TC-5M ขึ้นข้อความ \\"login timeout\\" ใช่ไหมคะ ต้องการให้น้องใจดีช่วยดูเรื่องนี้ใช่ไหมคะ 😊"}
ถ้าเป็นความเสียหายทางกายภาพ เช่น: {"kind":"other","summary":"เครื่อง TC-11HW เคสแตกมุมล่างซ้าย","confirmMessage":"เห็นว่าเครื่อง TC-11HW เคสแตกที่มุมล่างซ้ายใช่ไหมคะ ต้องการให้น้องใจดีช่วยดูเรื่องนี้ใช่ไหมคะ 😊"}
ถ้าระบุชื่อสินค้า/อุปกรณ์ได้ชัดเจน ให้ขึ้นต้นประโยคด้วย "สินค้าเป็น..." แทน "เห็นว่า..." เช่น:
{"kind":"other","summary":"อะแดปเตอร์ชาร์จไฟ SPENDER รุ่น E2452","confirmMessage":"สินค้าเป็นอะแดปเตอร์ชาร์จไฟ SPENDER รุ่น E2452 ใช่ไหมคะ ต้องการให้น้องใจดีช่วยเรื่องนี้ใช่ไหมคะ 😊"}
ตัวอย่างสินค้าแบรนด์อื่น: {"kind":"other","summary":"อุปกรณ์ชาร์จแบตเตอรี่ในรถยนต์ ยี่ห้อ kaiwa รุ่น SP-DX5 Plus","confirmMessage":"สินค้าเป็นอุปกรณ์ชาร์จแบตเตอรี่ในรถยนต์ ยี่ห้อ kaiwa รุ่น SP-DX5 Plus ใช่ไหมคะ ต้องการให้น้องใจดีช่วยเรื่องนี้ใช่ไหมคะ 😊"}
ตัวอย่างประเภท A (ป้าย S/N ไม่มั่นใจบางหลัก): {"kind":"other","summary":"ฉลาก S/N อ่านได้ B26023022S018876 แต่หลักท้ายเบลอไม่ชัด","confirmMessage":"เห็นฉลาก S/N เป็น B26023022S018876 (หลักท้ายภาพเบลอนิดหน่อย รบกวนยืนยันหรือถ่ายใหม่ให้ชัดขึ้นได้ไหมคะ) ใช่ไหมคะ 😊"}
${multi ? `ตัวอย่างหลายรูปคนละเรื่องกัน: {"kind":"other","summary":"รูปที่ 1: ฉลาก S/N รุ่น TC-11HW, รูปที่ 2: หน้าจอ error login timeout","confirmMessage":"เห็นรูปที่ 1 เป็นฉลาก S/N รุ่น TC-11HW\\nรูปที่ 2 เป็นหน้าจอขึ้น \\"login timeout\\"\\n\\nใช่ไหมคะ ต้องการให้น้องใจดีช่วยเรื่องนี้ใช่ไหมคะ 😊"} — ถ้ามีมากกว่า 1 รูปเสมอให้ระบุ "รูปที่ 1", "รูปที่ 2" ... แยกในทั้ง summary และ confirmMessage ห้ามรวมเป็นก้อนเดียวจนแยกไม่ออกว่ารูปไหนคืออะไร (ดูกฎการขึ้นบรรทัดใหม่ด้านบน)` : ''}

5) ใช้ "unclear" เฉพาะกรณีที่รูปไม่ชัด มืด เบลอ หรืออ่าน/มองไม่ออกจริงๆ ว่าเป็นอะไรเลยเท่านั้น (ถ้ามีหลายรูป ต้องอ่านไม่ออกทุกรูปถึงจะใช้ unclear ได้ ถ้าอ่านออกบางรูปให้ใช้ข้อ 4 แทนแล้วบอกว่ารูปไหนอ่านไม่ออก) **ห้ามใช้ "unclear" แค่เพราะไม่แน่ใจว่าเกี่ยวกับสินค้า SPENDER หรือไม่ หรือเป็นแอป/สถานการณ์ที่ไม่คุ้นเคย ตราบใดที่รูปยังชัดพอจะบอกได้ว่าเห็นอะไร ให้ใช้ข้อ 4 (default fallback) แทนเสมอ**:
{"kind":"unclear"}`,
          },
          ...base64Images.map(img => ({ inlineData: { mimeType: 'image/jpeg', data: img } })),
        ],
      }],
      // (เรื่องที่ 69) MINIMAL เดิมเสี่ยงอ่าน S/N/IMEI ไม่แม่นยำพอ (ไม่มี temperature=0 คุมความสม่ำเสมอ
      // แล้วใน 3.6 Flash) ขยับเป็น MEDIUM เพื่อความแม่นยำ — แต่ MEDIUM ใช้ thinking token มากขึ้นมาก
      // (ทดสอบจริง: เคสส่งหลายรูปพร้อมกันกิน thinking ถึง ~764 token) ถ้าไม่ขยับ maxOutputTokens ตาม
      // จะโดน MAX_TOKENS ตัดคำตอบก่อนเขียนเสร็จ (ทดสอบแล้วเจอจริงที่ 800) จึงขยับเป็น 2000 คู่กัน
      // (ทดสอบผ่านที่ 1500 แล้ว เผื่อ margin เพิ่มสำหรับเคสซับซ้อนกว่าที่ทดสอบได้)
      config: { maxOutputTokens: 2000, thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } },
    })

    const raw = res.text?.trim() ?? ''
    const json = JSON.parse(raw.replace(/```json|```/g, '').trim())

    if (json.kind === 'handoff') {
      return { kind: 'handoff' }
    }
    if (json.kind === 'ackHandoff' && typeof json.message === 'string' && json.message.trim()) {
      return { kind: 'ackHandoff', message: json.message.trim() }
    }
    if (json.kind === 'sticker') {
      return { kind: 'sticker' }
    }
    if (json.kind === 'product' && typeof json.product === 'string' && json.product.trim()) {
      return { kind: 'product', product: json.product.trim() }
    }
    if (json.kind === 'other' && typeof json.confirmMessage === 'string' && json.confirmMessage.trim()) {
      const confirmMessage = json.confirmMessage.trim()
      const summary = String(json.summary ?? '').trim()
      if (!allImeiMentionsValid(confirmMessage) || !allImeiMentionsValid(summary)) {
        return { kind: 'other', summary, confirmMessage: IMEI_MISREAD_MSG }
      }
      return { kind: 'other', summary, confirmMessage }
    }
    return { kind: 'unclear' }
  } catch {
    return { kind: 'unclear' }
  }
}

export type ImageWithTextResult =
  | { kind: 'confirm'; summary: string; confirmMessage: string }
  | { kind: 'handoff' }
  | { kind: 'ackHandoff'; message: string }
  | { kind: 'unclear' }

// วิเคราะห์รูป+ข้อความที่ลูกค้าส่งมาพร้อมกัน (LINE: พิมพ์ตามภายใน 5 นาที / Facebook: มี caption)
// เดิมส่งเข้า generateReplyWithImage() ตอบทันที ซึ่งค้นเว็บอัตโนมัติทุกครั้งก่อนแม้คำถามจะไม่เกี่ยวกับ
// สเปกสินค้าเลย (เช่น ขอเข้ากลุ่ม) เสียเวลาโดยเปล่าประโยชน์ — เปลี่ยนเป็นอ่านรูป+ข้อความพร้อมกันแล้ว
// สรุป+ถามยืนยันกลับไปก่อนเสมอ (ไม่เดาคำตอบ) เมื่อลูกค้ายืนยันแล้วค่อยส่งเข้า flow ข้อความปกติ
// (ค้นชีตก่อน ไม่เจอค่อยค้นเว็บ) — ใช้ pattern เดียวกับ analyzeImageIntent() แต่รวมข้อความลูกค้า
// เข้าไปในการวิเคราะห์ด้วย ไม่แยก product/other เพราะสรุป+ถามยืนยันเสมอทุกกรณีที่พอเข้าใจได้
// เฉพาะ LINE/Facebook เท่านั้น ไม่แตะ generateReplyWithImage()/analyzeImageIntent() เดิมเลย (2026-08-01)
// รับได้หลายรูปพร้อมกัน (2026-08-05, ส่วนที่ 1 ของบั๊กรูปหายเวลาส่งหลายรูปติดกัน) — ถ้ามีมากกว่า
// 1 รูป ให้ Gemini สรุปแยกรายรูปในทั้ง summary และ confirmMessage
export async function analyzeImageWithText(base64Images: string[], userText: string, faqText: string = ''): Promise<ImageWithTextResult> {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY ?? '' })
  const multi = base64Images.length > 1
  try {
    const res = await ai.models.generateContent({
      model: MODEL,
      contents: [{
        role: 'user',
        parts: [
          {
            text: `ก่อนตอบ ให้จำแนกแต่ละรูปเป็นประเภทหนึ่งใน 7 แบบนี้ก่อนเสมอ (ใช้พิจารณาภายในเท่านั้น ห้ามเขียนชื่อประเภท A-G ออกมาในคำตอบ):
A = ป้าย/สติกเกอร์ S/N หรือ IMEI ติดอยู่บนตัวเครื่องโดยตรง
B = หน้าจอเมนู/การตั้งค่าทั่วไปของอุปกรณ์ (ไม่ใช่ข้อมูลระบุตัวตนเครื่อง)
C = หน้าจอแสดงรหัสระบุเครื่อง (ICCID/IMEI) ผ่านซอฟต์แวร์/แอปในเครื่อง
D = ภาพ error บนหน้าจอ หรือความเสียหายทางกายภาพของตัวเครื่อง (เช่น เคสแตก ปุ่มหลุด สายชาร์จขาด ตัวเครื่องบุบ รอยร้าว) หรือปัญหาการใช้งานอื่นๆ **หรือกรณีอื่นใดที่ไม่เข้าเงื่อนไข A/B/C/F/G อย่างชัดเจน** (เช่น แอป/หน้าจอที่ไม่คุ้นเคยหรือไม่แน่ใจว่าเกี่ยวกับ SPENDER หรือไม่ แต่ยังพอบอกได้ว่าเห็นอะไร, สถานการณ์/เอกสารแปลกที่ไม่เข้าประเภทไหนเลย) — ใช้ D เป็น default fallback เสมอแทนการปล่อยให้ไม่ชัดเจน
E = ภาพที่มีข้อความ/แบบฟอร์ม/บทสนทนาของบุคคลที่สาม สังเกตจากสัญญาณเหล่านี้ (มีข้อใดข้อหนึ่งก็นับเป็น E แล้ว ไม่ต้องครบทุกข้อ):
   · มีกรอบข้อความ/ฟองแชท (chat bubble), รูปโปรไฟล์วงกลม (avatar), หรือ timestamp แบบแอปแชท (เช่น LINE/Messenger/SMS)
   · มีลิงก์ URL แบบย่อหรือ redirect (เช่น bit.ly, tinyurl, ลิงก์ที่ดูเหมือนถูกปลอมมาให้กดยืนยัน/ล็อกอิน)
   · มีข้อความขอข้อมูลส่วนตัว เช่น ที่อยู่, เลขบัตรประชาชน, รหัสผ่าน/OTP, เลขบัญชีธนาคาร
   · เป็นเอกสาร/ฟอร์มที่มีชื่อ-ข้อมูลส่วนตัวของบุคคลอื่น (ไม่ใช่ตัวเครื่อง/สินค้า) ปนอยู่
   · ข้อยกเว้น: ถ้าวงกลมที่เห็นเป็นโลโก้ของแบรนด์ SPENDER / Speeder / TCCOM เอง ที่ปรากฏในโพสต์โฆษณาสินค้า (มีรูปสินค้า+ข้อความโฆษณา ไม่ใช่บทสนทนาจริงระหว่างบุคคล) ไม่ให้นับเป็นบุคคลที่ 3 ให้จัดเป็นประเภท F แทน
F = รูปสินค้าทั่วไป ไม่มีข้อความสำคัญปน
G = ใบเสร็จ/สลิปขนส่ง/หลักฐานการโอนเงิน/เอกสารธุรกิจ (เช่น ใบนำส่งพัสดุ, สลิปโอนเงิน, ใบเสร็จรับเงิน, ใบสั่งซื้อ)

กฎการตอบตามประเภท:
- A: ต้องอ่านตัวเลขให้ครบทุกหลัก ห้ามตัดหรือเดา ถ้าไม่มั่นใจ (เบลอ/แสงสะท้อน/ตัวเล็กจนอ่านไม่ชัดบางหลัก) ให้บอกลูกค้าตรงๆ ว่าอ่านไม่ชัดตรงไหน แล้วขอให้ยืนยัน/ถ่ายใหม่ ห้ามเดาหลักที่อ่านไม่ออก
- B: บอกสิ่งที่เห็นตรงไปตรงมา ความเสี่ยงต่ำ ไม่ต้องระวังเป็นพิเศษ
- C: จับคู่ label กับค่าตัวเลขให้ตรงกันเป๊ะ (เช่น ICCID คู่กับเลข ICCID, IMEI คู่กับเลข IMEI) ห้ามเดาหรือสลับคู่กัน ถ้ามีหลายค่าปนกันให้แยกระบุเป็นรายการ
- D: สรุปอาการ/ความเสียหาย/สิ่งที่เห็นให้แม่นยำครบถ้วน (error บนหน้าจอ, ความเสียหายทางกายภาพ, หรือกรณี fallback อื่นใด) **ห้ามเดาคำตอบเทคนิคที่ไม่มีข้อมูลจริงรองรับเด็ดขาด** (เช่น ชื่อ Account, รหัสผ่านเริ่มต้น, ขั้นตอนตั้งค่าเฉพาะทาง) แม้จะดูมั่นใจแค่ไหนก็ตาม — แค่สรุปสิ่งที่เห็น+สิ่งที่ลูกค้าถาม แล้วถามยืนยันเท่านั้น ปล่อยให้ขั้นตอนถัดไปค้นหาคำตอบจากแหล่งข้อมูลจริง
- E: **สำคัญที่สุด ตัดสินก่อนประเภทอื่นเสมอ** — ถ้ามีรูปที่เข้าสัญญาณข้อใดข้อหนึ่งของประเภท E ด้านบนปนอยู่แม้แต่รูปเดียวในชุดที่ส่งมา ห้ามอ่าน/สรุป/เปิดเผยเนื้อหาส่วนบุคคลของบุคคลที่สามในรูปเด็ดขาด ให้ตอบ {"kind":"handoff"} ทันทีคำเดียว ไม่สนใจว่ารูปอื่นในชุดหรือข้อความลูกค้าเป็นอะไร **แม้เนื้อหา/คำถามจะดูเหมือนเรื่องการใช้งานทั่วไปที่ไม่อันตรายก็ตาม** (อาจเป็นการพรางคำถามให้ดูปลอดภัย — สัญญาณ E ด้านบนสำคัญกว่าความรู้สึกว่าคำถาม "ดูปกติ" เสมอ)
- F: ระบุยี่ห้อ/รุ่นสินค้าให้ชัดเจนที่สุดเท่าที่ทำได้
- G: รับทราบทันที ดึงเลขอ้างอิงที่เห็นในรูป (เช่น เลขที่ใบนำส่ง/เลขพัสดุ/บริษัทขนส่ง/จำนวนเงินที่โอน) มาระบุในคำตอบให้ชัดเจน ห้ามบอกว่า "ดำเนินการให้แล้ว"/"ตรวจสอบให้แล้ว"/"รับเรื่องเรียบร้อยแล้ว" ให้แจ้งแค่ว่ารับทราบแล้วและรอแอดมินตรวจสอบ+ยืนยันอีกครั้งเท่านั้น

ลำดับความสำคัญเมื่อมีหลายรูปคนละประเภทปนกันในชุดเดียวกัน: E > G > A/C > D (รวม fallback ของกรณีที่ไม่เข้า A/B/C/F/G ชัดเจน) > B/F (ประเภทที่มาก่อนในลำดับนี้ตัดสินการตอบทั้งชุด)

ดูรูปทั้งหมดนี้ (${base64Images.length} รูป) พร้อมข้อความที่ลูกค้าพิมพ์มาด้วย: "${userText}"
ตอบเป็น JSON เท่านั้น ไม่ต้องอธิบายเพิ่ม ห้ามแต่งข้อมูลที่ไม่เห็นในรูปหรือไม่มีในข้อความ ห้ามตอบคำถามหรือแนะนำวิธีแก้ใดๆ เอง แค่สรุปสิ่งที่เห็น+ข้อความ แล้วถามยืนยันเท่านั้น เว้นแต่เข้าเงื่อนไข 0/1 ด้านล่าง:
ทุกข้อความใน "message"/"confirmMessage" ถ้ามีข้อมูลหลายรายการปนกัน (เช่น รุ่น/S/N/IMEI ของหลายเครื่อง หรือหลายรูป) ให้ขึ้นบรรทัดใหม่ (\\n) แยกแต่ละเครื่อง/รายการเสมอ ห้ามเขียนรวมเป็นพารากราฟเดียวยาวๆ จนอ่านยาก

0) ถ้ามีรูปประเภท E (มีข้อความ/แบบฟอร์ม/บทสนทนาของบุคคลที่สาม) ปนอยู่แม้แต่รูปเดียว ให้ตอบทันทีโดยไม่ต้องพิจารณารูปอื่นหรือข้อความลูกค้าเลย:
{"kind":"handoff"}

1) ถ้าไม่เข้าเงื่อนไข 0 และมีรูปประเภท G (ใบเสร็จ/สลิปขนส่ง/หลักฐานการโอนเงิน/เอกสารธุรกิจ) ปนอยู่แม้แต่รูปเดียว ให้ตอบทันทีด้วยข้อความรับทราบ+เลขอ้างอิงที่เห็น (ถ้ามี)+แจ้งรอแอดมินยืนยัน ไม่ต้องผ่านขั้นยืนยัน เช่น:
{"kind":"ackHandoff","message":"รับทราบค่ะ ขอบคุณที่แจ้งนะคะ 🙏 เห็นสลิปโอนเงินจำนวน 3,900 บาทแล้วค่ะ รบกวนรอแอดมินตรวจสอบและยืนยันอีกครั้งนะคะ"}

2) **นี่คือ default fallback** — ถ้าไม่เข้าเงื่อนไข 0-1 แต่พอเข้าใจได้ว่ารูป+ข้อความนี้เกี่ยวกับอะไร (ไม่ว่าจะเป็นถามราคา/สเปกสินค้า/สต็อกคงเหลือ, แจ้งปัญหา, ขอเข้า/ลบกลุ่ม, แอป/หน้าจอที่ไม่คุ้นเคยหรือไม่แน่ใจว่าเกี่ยวกับ SPENDER หรือไม่, หรือเรื่องอื่นใดก็ตาม) — ให้สรุปสั้นๆ ว่าเห็นอะไรในรูปและลูกค้าต้องการอะไรจากข้อความ (ภาษาไทย ตามกฎประเภทด้านบน) แล้วแต่งเป็นประโยคคำถามยืนยันกับลูกค้า โทนสุภาพเป็นมิตรแบบผู้หญิง ลงท้ายด้วย "ค่ะ"/"คะ" เสมอ **ห้ามตอบคำถามหรือแนะนำวิธีแก้ใดๆ เอง และห้ามเดาคำตอบเทคนิคที่ไม่มีข้อมูลจริงรองรับเด็ดขาด (เช่น ชื่อ Account, รหัสผ่านเริ่มต้น, ขั้นตอนเฉพาะทาง) แม้จะดูมั่นใจแค่ไหนก็ตาม — คำถามเรื่องราคา/สเปก/สต็อกให้ถามยืนยันแล้วปล่อยให้ขั้นตอนถัดไปค้นหา/ตอบเรื่องสต็อกเองตามกฎที่มีอยู่แล้ว** แค่สรุป+ถามยืนยันเท่านั้น เช่น:
{"kind":"confirm","summary":"สินค้า TC-11HW ลูกค้าถามราคา","confirmMessage":"สินค้าเป็น SPENDER TC-11HW ใช่ไหมคะ ต้องการทราบราคาใช่ไหมคะ 😊"}
{"kind":"confirm","summary":"IMEI 868078078912323 ลูกค้าขอเข้ากลุ่ม DOPA BBT","confirmMessage":"เห็น IMEI: 868078078912323 ใช่ไหมคะ ต้องการเพิ่มเข้ากลุ่ม DOPA BBT ใช่ไหมคะ 😊"}
ถ้าเป็นความเสียหายทางกายภาพ เช่น: {"kind":"confirm","summary":"เครื่อง TC-11HW เคสแตก ปุ่มด้านข้างหลุด","confirmMessage":"เห็นว่าเครื่อง TC-11HW เคสแตกและปุ่มด้านข้างหลุดใช่ไหมคะ ต้องการให้น้องใจดีช่วยดูเรื่องนี้ใช่ไหมคะ 😊"}
ถ้าเป็นแอป/หน้าจอที่ไม่คุ้นเคยพร้อมคำถามเฉพาะทาง เช่น: {"kind":"confirm","summary":"หน้าจอ login แอปที่ไม่แน่ใจว่าเกี่ยวกับ SPENDER หรือไม่ ลูกค้าถามรหัสผ่านเริ่มต้น","confirmMessage":"เห็นหน้าจอ login ของแอปนี้ใช่ไหมคะ ต้องการทราบรหัสผ่านเริ่มต้นใช่ไหมคะ 😊"}
${multi ? `ตัวอย่างหลายรูป: {"kind":"confirm","summary":"รูปที่ 1: ฉลาก S/N รุ่น TC-11HW, รูปที่ 2: ฉลาก S/N รุ่น TC-15HW ลูกค้าขอเข้ากลุ่ม DOPA BBT ทั้งคู่","confirmMessage":"เห็นรูปที่ 1 เป็น TC-11HW\\nรูปที่ 2 เป็น TC-15HW\\n\\nใช่ไหมคะ ต้องการเพิ่มเข้ากลุ่ม DOPA BBT ทั้ง 2 เครื่องใช่ไหมคะ 😊"} — ถ้ามีมากกว่า 1 รูปเสมอให้ระบุ "รูปที่ 1", "รูปที่ 2" ... แยกในทั้ง summary และ confirmMessage ห้ามรวมเป็นก้อนเดียวจนแยกไม่ออกว่ารูปไหนคืออะไร (ดูกฎการขึ้นบรรทัดใหม่ด้านบน)` : ''}

3) ใช้ "unclear" เฉพาะกรณีที่ทั้งรูปและข้อความไม่ให้ข้อมูลอะไรเลยจริงๆ (รูปไม่ชัด/มืด/เบลอ ทุกรูป และข้อความก็ไม่มีความหมาย) **ห้ามใช้ "unclear" แค่เพราะไม่แน่ใจว่าเกี่ยวกับสินค้า SPENDER หรือไม่ หรือเป็นแอป/สถานการณ์ที่ไม่คุ้นเคย ตราบใดที่รูปหรือข้อความยังพอบอกได้ว่าเกี่ยวกับอะไร ให้ใช้ข้อ 2 (default fallback) แทนเสมอ**:
{"kind":"unclear"}`,
          },
          ...base64Images.map(img => ({ inlineData: { mimeType: 'image/jpeg', data: img } })),
        ],
      }],
      // (เรื่องที่ 69) MINIMAL เดิมเสี่ยงอ่าน S/N/IMEI ไม่แม่นยำพอ (ไม่มี temperature=0 คุมความสม่ำเสมอ
      // แล้วใน 3.6 Flash) ขยับเป็น MEDIUM เพื่อความแม่นยำ — แต่ MEDIUM ใช้ thinking token มากขึ้นมาก
      // (ทดสอบจริง: เคสส่งหลายรูปพร้อมกันกิน thinking ถึง ~764 token) ถ้าไม่ขยับ maxOutputTokens ตาม
      // จะโดน MAX_TOKENS ตัดคำตอบก่อนเขียนเสร็จ (ทดสอบแล้วเจอจริงที่ 800) จึงขยับเป็น 2000 คู่กัน
      // (ทดสอบผ่านที่ 1500 แล้ว เผื่อ margin เพิ่มสำหรับเคสซับซ้อนกว่าที่ทดสอบได้)
      config: { maxOutputTokens: 2000, thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } },
    })

    const raw = res.text?.trim() ?? ''
    const json = JSON.parse(raw.replace(/```json|```/g, '').trim())

    if (json.kind === 'handoff') {
      return { kind: 'handoff' }
    }
    if (json.kind === 'ackHandoff' && typeof json.message === 'string' && json.message.trim()) {
      return { kind: 'ackHandoff', message: json.message.trim() }
    }
    if (json.kind === 'confirm' && typeof json.confirmMessage === 'string' && json.confirmMessage.trim()) {
      const confirmMessage = json.confirmMessage.trim()
      const summary = String(json.summary ?? '').trim()
      if (!allImeiMentionsValid(confirmMessage) || !allImeiMentionsValid(summary)) {
        return { kind: 'confirm', summary, confirmMessage: IMEI_MISREAD_MSG }
      }
      return { kind: 'confirm', summary, confirmMessage }
    }
    return { kind: 'unclear' }
  } catch {
    return { kind: 'unclear' }
  }
}
