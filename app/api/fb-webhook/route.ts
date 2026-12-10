import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { fetchFAQ, findExactMatch } from '@/lib/sheet'
import { generateReply, analyzeImageIntent, analyzeImageWithText } from '@/lib/gemini'
import { shouldHandoff, shouldHandoffImmediate, shouldHandoffDeferred, isOwnerRequest, OWNER_REQUEST_OFF_HOURS_MSG, notifyAdminFacebook } from '@/lib/handoff'
import { redis } from '@/lib/redis'
import { getHistory, saveHistoryExtended } from '@/lib/history'
import { log } from '@/lib/log'
import { isScheduledOff } from '@/lib/schedule'
import { getActiveHolidayNotice } from '@/lib/holidays'
import { shouldGreet, getWelcomeMessage } from '@/lib/greeting'
import { logChat } from '@/lib/chatlog'
import { withUserSendLock } from '@/lib/sendLock'
import { withUserProcessingLock } from '@/lib/processingLock'

export const runtime = 'nodejs'
export const maxDuration = 60

const NOT_FOUND = '[NOT_FOUND]'
// (เรื่องที่ 67) ตัดวงเล็บออก — Gemini บางครั้งเขียน "OUT_OF_DOMAIN" โดยไม่มีวงเล็บ ทำให้ reply.includes()
// เดิมพลาด ปล่อยคำสั่งควบคุมดิบหลุดไปให้ลูกค้าเห็น — sync กับ line-webhook.ts/web-chat.ts (ดูจุดที่ 2
// ด้านล่างด้วย: strict equality ของ postback flow ก็ต้องเปลี่ยนเป็น includes() คู่กัน ไม่งั้นจะกลาย
// เป็นตรวจพลาดกรณีที่ Gemini ใส่วงเล็บถูกต้องแทน)
const OUT_OF_DOMAIN = 'OUT_OF_DOMAIN'
const OUT_OF_DOMAIN_MSG = 'น้องใจดีเป็นผู้ช่วยด้านวิทยุสื่อสารเท่านั้นค่ะ ต้องการสอบถามข้อมูลวิทยุสื่อสารรุ่นไหนคะ'
const DEFAULT_REPLY = 'ขออภัยค่ะ น้องใจดีไม่พบข้อมูล ต้องการติดต่อแอดมินแจ้งได้เลยนะคะ'
const PRE_HANDOFF_TTL = 600
const RETRY_TTL = 600
const HOLIDAY_NOTIFIED_TTL = 23 * 3600
const LAST_ANSWER_TTL = 2 * 60
const MSG_RATE_TTL = 10
const MSG_RATE_LIMIT = 5
const NONSENSE_TTL = 10 * 60
const FB_IMG_TTL = 600             // 10 นาที
const GEMINI_UNAVAILABLE = '[GEMINI_UNAVAILABLE]'
const UNAVAILABLE_MSG = 'ขออภัยค่ะ ระบบกำลังประมวลผลนานกว่าปกติ 🙏\nแอดมินจะรีบตอบกลับในเวลาทำการ 08:00–17:00 น. นะคะ'
// รูปภาพประเภท E (มีข้อความ/แบบฟอร์ม/บทสนทนาของบุคคลที่สาม) — handoff ทันทีไม่ผ่านขั้นยืนยัน
// ไม่ไหลเข้า protocol ไหนเลย (2026-08-06, ส่วนที่ 2 ของงานจำแนกรูปภาพ)
const IMAGE_HANDOFF_MSG = 'รบกวนรอแอดมินตรวจสอบและติดต่อกลับนะคะ 🙏 หรือสอบถามข้อมูลเพิ่มเติมได้เลยนะคะ'

// ลูกค้ายืนยันสั่งซื้อ (เช่น "สั่งเลยค่ะ" หลังบอทเสนอราคา) — ตอบตามเวลาทำการ ไม่ผ่าน Gemini
const ORDER_CONFIRM_TTL = 20 * 60 // 20 นาที กันตอบซ้ำ (เฉพาะในเวลาทำการ)
const ORDER_CONFIRM_RE = /สั่งเลย|อยากสั่ง|ต้องการซื้อ|จะซื้อ|สั่งได้ไหม|ซื้อยังไง|โอนเงิน|ชำระเงิน|จ่ายเงิน/u
// (เรื่องที่ 84) sync กับ line-webhook.ts — ดูเหตุผลเต็มที่นั่น
const ORDER_CONFIRM_MAX_EXTRA_CHARS = 15
function isOrderConfirmMessage(message: string): boolean {
  const match = ORDER_CONFIRM_RE.exec(message)
  if (!match) return false
  return message.trim().length <= match[0].length + ORDER_CONFIRM_MAX_EXTRA_CHARS
}
const ORDER_CONFIRM_WAIT_MSG = 'กรุณารอสักครู่นะคะ'
// (เรื่องที่ 74) เดิมระบุ "วันทำการถัดไป" ขัดแย้งกับประโยคแรกที่บอกว่า 08:00 น. — sync กับ line-webhook/
// route.ts (ดูเหตุผลเต็มที่นั่น)
const ORDER_CONFIRM_OFF_HOURS_MSG = 'ขณะนี้อยู่นอกเวลาทำการ โดยเจ้าหน้าที่จะเริ่มให้บริการในช่วงเวลา 08:00–17:00 น. นะคะ ลูกค้าสามารถพิมพ์ข้อความไว้ได้เลย เจ้าหน้าที่จะรีบตอบกลับในเวลาทำการนะคะ'

// บันทึก error ถาวรลง Redis กัน Vercel log หมดเวลาก่อนเช็คทัน — sync กับ line-webhook/route.ts
// (2026-08-20, เรื่องที่ 61)
async function logWebhookError(entry: { userId: string; channel: 'line' | 'facebook'; type: string; detail: string }) {
  try {
    await redis.lpush('webhook_error_log', JSON.stringify({ ts: new Date().toISOString(), ...entry }))
    await redis.ltrim('webhook_error_log', 0, 499)
  } catch { /* Redis ล่ม — ข้าม */ }
}

function getHandoffMessage(): string {
  const thaiHour = (new Date().getUTCHours() + 7) % 24
  // (เรื่องที่ 77) sync กับ line-webhook.ts — ดูเหตุผลเต็มที่นั่น
  return thaiHour >= 18 || thaiHour < 8
    ? 'ขณะนี้อยู่นอกเวลาทำการ รอแอดมินติดต่อกลับนะคะ 🙏 ทีมงานให้บริการในเวลาทำการ 08:00–17:00 น. ค่ะ'
    : 'รับเรื่องไว้แล้วนะคะ 🙏 ทีมงานจะรีบติดต่อกลับให้เร็วที่สุดค่ะ'
}

// (เรื่องที่ 99, เฉพาะ Facebook) ลิงก์แอดเพื่อน LINE OA ทางการ — ส่งเป็นข้อความแยกต่างหาก
// "มีแค่ลิงก์อย่างเดียว ไม่ปนข้อความอื่น" เสมอ เพราะทดสอบจริงแล้วว่า Facebook Messenger จะ unfurl
// เป็นการ์ดพรีวิว (รูป+ชื่อบัญชี+QR) ก็ต่อเมื่อข้อความมีแค่ลิงก์ล้วนๆ เท่านั้น — ไม่แก้ไขข้อความเดิม
// ที่มีคำว่า "@spenderclub" เลย (ของเดิมตั้งใจให้ลูกค้าอ่านแล้วพิมพ์ค้นหาเอง) แค่แถมข้อความนี้ต่อท้าย
// เป็นทางเลือกเสริมให้กดได้เลย
// (2026-09-08) เดิมใช้ลิงก์ย่อ 'https://lin.ee/ogHb2tW' — เจอเคสจริง: กดจากในแอป Messenger
// (in-app browser) แล้วไปต่อ "เปิด LINE" ไม่ได้เป็นบางครั้ง (ไม่คงเส้นคงวา) สันนิษฐานว่าลิงก์ย่อ
// ต้อง redirect ไปปลายทางจริงอีกที ทำให้ in-app browser ที่จำกัดสิทธิ์อยู่แล้วยิ่งมีโอกาสบล็อกการ
// เปิดแอปอื่นต่อกลางทาง — เปลี่ยนมาใช้ลิงก์ปลายทางจริงของ LINE OA ตรงๆ (ไม่ต้อง redirect ผ่าน
// lin.ee อีก) ยังไม่ยืนยัน 100% ว่าแก้ปัญหาถาวร เพราะพฤติกรรมที่เจอไม่คงเส้นคงวาตั้งแต่แรก
// อาจมีปัจจัยอื่นจากฝั่ง Facebook/LINE ปนอยู่ด้วยที่ควบคุมไม่ได้จากโค้ดฝั่งเรา
const LINE_ADD_FRIEND_URL = 'https://page.line.me/esm0427a?oat__id=7122368&openQrModal=true'

// (เรื่องที่ 101, เฉพาะ Facebook) คำตอบที่ Gemini แต่งเอง หรือคำตอบสำเร็จรูปจาก FAQ Sheet (เช่น
// row spender-network-15) บางแถวมีคำว่า "@spenderclub" ปนอยู่เพื่อชี้ทางให้ลูกค้าติดต่อทาง LINE —
// จุดพวกนี้ไม่ใช่ข้อความคงที่ 4 จุดที่แนบลิงก์ไว้แล้วในเรื่องที่ 99 (เช็คไม่ครอบคลุมเพราะมาจาก Gemini/
// FAQ Sheet ไม่ใช่ string คงที่ในไฟล์นี้) — เช็คข้อความขาออกทุกข้อความที่ fbSendReply() แทน ถ้าเจอ
// "@spenderclub" ให้แนบลิงก์ตามหลังเป็นข้อความที่สองแบบเดียวกับเรื่องที่ 99 — กันส่งซ้ำถี่เกินไปด้วย
// pattern เดียวกับ shouldGreet() (lib/greeting.ts): SET NX EX 24 ชม. ต่อ 1 psid ส่งได้แค่ 1 ครั้ง
// ต่อวัน ไม่ว่าจะเจอคำนี้กี่ครั้งก็ตามในช่วงเวลานั้น — ไม่แตะ 4 จุดเดิมของเรื่องที่ 99 เลย (ยังคง
// ส่งทุกครั้งไม่มีการกันซ้ำเหมือนเดิม เพราะยังไม่ได้สั่งให้เปลี่ยนพฤติกรรมจุดนั้น)
const LINE_LINK_DEDUP_TTL = 24 * 3600
async function shouldSendLineLink(psid: string): Promise<boolean> {
  try {
    const result = await redis.set(`line_link_sent:fb:${psid}`, '1', { ex: LINE_LINK_DEDUP_TTL, nx: true })
    return result !== null
  } catch {
    return false
  }
}

// (เรื่องที่ 103, เฉพาะ Facebook, ต่อยอดเรื่องที่ 102) ตารางจับคู่ ad_id (จาก event.referral ตอน
// ลูกค้ากดโฆษณา Click-to-Messenger เข้ามา) → ชื่อสินค้า — ต้องเพิ่มเองทุกครั้งที่มีโฆษณาใหม่
// (ดูเลข ad_id จากหน้า Ads Manager ตอนสร้าง/แก้ไขโฆษณา) 2 รายการแรกใส่ไว้จากตัวอย่างจริงที่เจอ
// ระหว่างคุยกัน — แนวทางที่ใช้คือ "จำบริบทเงียบๆ" ไม่ใช่ทักทายทันที: ถ้าลูกค้าใหม่ (history ว่าง)
// มาจาก ad_id ที่รู้จัก จะแทรกบันทึกบริบทเข้า history ก่อนเท่านั้น ไม่ส่งข้อความทักทายเพิ่มเอง —
// ปล่อยให้ Gemini ใช้บริบทนี้ตอบคำถามกำกวมที่ตามมาเอง (เช่น "ราคาเท่าไหร่") ตาม logic ติดตาม
// บริบทจาก history ที่มีอยู่แล้วในระบบ ไม่ต้องแก้ lib/gemini.ts/lib/prompts.ts เลย
const AD_ID_PRODUCT_MAP: Record<string, string> = {
  '120252507799580589': 'TC-5M',
  '120249363754100589': 'TC-15HW',
}

// เรื่อง Spendernetwork (เข้า/ลบ/ย้ายกลุ่ม, ปัญหาการใช้งาน) — เฉพาะ Facebook ให้ชี้ทางไป LINE
// แทน handoffMsg ทั่วไป เพราะงานดูแลระบบ Spendernetwork ทำผ่านทีมที่ดูแลทาง LINE เป็นหลัก
// ใช้ข้อความเดียวกันทุกจุดที่เกี่ยวกับ Spendernetwork บน Facebook: HANDOFF ที่มี IMEI,
// คำขอเข้า/ลบกลุ่มที่ตรวจจับได้ทันที (isSpendernetworkRequest), และ guardrail กำกวมใน lib/prompts.ts (2026-08-01)
function getSpendernetworkRedirectMessage(): string {
  const thaiHour = (new Date().getUTCHours() + 7) % 24
  // (เรื่องที่ 75) จัดบรรทัดใหม่ให้อ่านง่ายขึ้นบน Messenger + แก้ "Spendernetwork" เป็น "Spender Network"
  // (มีเว้นวรรค) ให้ตรงกับชื่อที่ใช้ในข้อความต้อนรับจริง (lib/greeting.ts) ซึ่งเดิมเขียนไม่ตรงกัน
  const base = 'เกี่ยวกับ Spender Network ไม่ว่าจะเป็นเรื่องการเข้ากลุ่ม การลบกลุ่มสาธารณะ หรือปัญหาการใช้งานระบบ\n\nเพื่อให้ทีมงานสามารถดูแลและติดตามปัญหาได้อย่างครบถ้วน สามารถแอดไลน์ @spenderclub ได้เลยนะคะ 😊\n\nมีทีมซัพพอร์ตพร้อมให้คำแนะนำและดูแลลูกค้าโดยตรง\n🕗 ให้บริการตั้งแต่เวลา 08:00–17:00 น. ค่ะ'
  return thaiHour >= 18 || thaiHour < 8
    ? `ขณะนี้อยู่นอกเวลาทำการค่ะ 🙏 ${base}`
    : base
}

// ตรวจจับคำขอเรื่อง Spendernetwork แบบทันที (ก่อนค้น FAQ/เรียก Gemini) — เฉพาะ Facebook เท่านั้น
// แยกจาก lib/handoff.ts โดยตั้งใจ เพราะ shouldHandoffDeferred/Immediate ใช้ร่วมกับ LINE ด้วย
// ถ้าไปเพิ่มคำพวกนี้ในนั้นจะกระทบ LINE โดยไม่ตั้งใจ ทั้งที่ LINE มีทีมดูแลเรื่องนี้แยกอยู่แล้ว (2026-08-01)
const SPENDERNETWORK_TRIGGERS = ['เข้ากลุ่ม', 'ลบกลุ่ม', 'เพิ่มกลุ่ม', 'กลุ่มสาธารณะ', 'กลุ่มปิด', 'spendernetwork']
// (เรื่องที่ 79) เจอเคสจริง: ลูกค้าถามแค่ "เข้ากลุ่มยังไง" (แค่ถามข้อมูล ไม่ได้ขอทำรายการ) ก็โดน bypass
// ไปชี้ทาง LINE ทันทีแบบไม่มีเนื้อหาเหมือนกับคนที่ให้ IMEI+ชื่อกลุ่มครบพร้อมทำรายการจริง — ทั้งที่คำถาม
// แบบนี้อาจมีคำตอบอยู่ในชีต FAQ (spender-network-XX) อยู่แล้ว — เพิ่มคำที่บ่งบอกว่าลูกค้าแค่ถามข้อมูล
// ถ้าเจอปนกับ SPENDERNETWORK_TRIGGERS ให้ปล่อยเข้า Gemini ตอบจริงแทน ไม่ bypass — คำขอทำรายการตรงๆ
// (ไม่มีคำถามเหล่านี้ปน) ยัง bypass เหมือนเดิมทุกประการ ไม่เสี่ยง Gemini ล่มเพิ่ม
const SPENDERNETWORK_QUESTION_MARKERS = ['ยังไง', 'อย่างไร', 'คืออะไร', 'ทำไง', '?']
function isSpendernetworkRequest(message: string): boolean {
  const lower = message.toLowerCase()
  const hasTrigger = SPENDERNETWORK_TRIGGERS.some((trigger) => lower.includes(trigger.toLowerCase()))
  if (!hasTrigger) return false
  const isQuestion = SPENDERNETWORK_QUESTION_MARKERS.some((marker) => lower.includes(marker.toLowerCase()))
  return !isQuestion
}

// (เรื่องที่ 85) เจอเคสจริง: ลูกค้าส่ง Facebook "Like" sticker (ปุ่มยกนิ้วโป้งสีน้ำเงิน) ระหว่างคุยอยู่
// — Facebook ส่งสติกเกอร์มาเป็น attachment type:"image" เหมือนรูปจริงทุกประการ ทำให้ไหลเข้า
// analyzeImageIntent() ที่ออกแบบมาสำหรับตีความรูปสินค้า/เอกสารจริง ไม่ใช่สติกเกอร์แสดงอารมณ์/ตอบรับ —
// Gemini จำแนกถูกว่าเป็นรูปยกนิ้วโป้งแล้วถามยืนยันกลับ ("เห็นว่าเป็นรูปสัญลักษณ์ยกนิ้วโป้ง ใช่ไหมคะ")
// ทั้งที่ลูกค้าแค่ตอบรับ/รู้สึกพอใจเฉยๆ ไม่มีคำถามอะไรแฝงอยู่เลย — คล้ายกับกฎที่มีอยู่แล้วใน
// <reasoning_protocol> ขั้นที่ 1 ที่ให้ "👍" (พิมพ์เป็นตัวอักษร) ตอบแค่ "ยินดีให้บริการค่ะ" แต่กฎนั้นใช้ได้
// เฉพาะข้อความตัวอักษร ไม่ครอบคลุมสติกเกอร์ (มาเป็น attachment คนละเส้นทาง) — ตรวจสอบแล้วไม่มีอยู่ใน
// เอกสาร/ไม่เคยเห็น log จริงมาก่อนว่า sticker_id คือฟิลด์ที่ถูกต้อง 100% (อิงจากเอกสาร Facebook
// Messenger Platform ทั่วไป) — ถ้าสมมติฐานผิด ฟังก์ชันนี้จะคืนค่า false เสมอ (พฤติกรรมเหมือนเดิมก่อน
// แก้ ไม่ใช่การพังแบบใหม่) — log ผลตรวจไว้ถาวรทุกครั้งเพื่อยืนยัน/แก้ไขต่อได้ในอนาคตหากจำเป็น
function isStickerAttachment(attachments?: Array<{ type: string; payload: { url?: string; sticker_id?: number } }>): boolean {
  return (attachments ?? []).some((a) => a.type === 'image' && a.payload?.sticker_id != null)
}

// ส่งข้อความ text ผ่าน Facebook Send API — เช็ค response.ok จริง (เดิม fetch() ไม่ throw ตอนเจอ
// HTTP error status เช่น 429 ทำให้โค้ดคิดว่าส่งสำเร็จทั้งที่จริงไม่ถึงลูกค้าเลย) ถ้าเจอ 429 (rate limit
// ชั่วคราว) รอแล้วลองใหม่ สูงสุด 2 ครั้งเพิ่ม (backoff เพิ่มขึ้นเรื่อยๆ 800ms → 1500ms) รวมสูงสุด
// 3 ครั้ง — ปรับจาก retry ครั้งเดียวเป็นหลายครั้งเพราะพบเคสจริงที่ 429 ยังไม่หายหลัง retry แค่ 1
// ครั้ง (2026-08-04)
const FB_SEND_RETRY_DELAYS_MS = [800, 1500]

// เจอเคสจริง (2026-10-20): ส่งข้อความไม่สำเร็จ 400 - Bad Request ซ้ำหลายครั้ง — ไม่เคยระบุ
// messaging_type มาก่อนเลย (field ที่ Facebook ใช้ตัดสินเงื่อนไขการส่งข้อความ) เพิ่ม 'RESPONSE'
// ให้ถูกต้องตามสเปก ลดโอกาสโดนปฏิเสธจากการไม่ระบุ field นี้ — ข้อความที่บอทส่งเป็นการตอบกลับ
// ทันทีหลังลูกค้าทักมาเสมอ จึงอยู่ในเงื่อนไขของ RESPONSE อยู่แล้วโดยธรรมชาติ
async function fbSendRequest(psid: string, text: string): Promise<Response> {
  return fetch(
    `https://graph.facebook.com/v19.0/me/messages?access_token=${process.env.FACEBOOK_PAGE_ACCESS_TOKEN ?? ''}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: psid }, messaging_type: 'RESPONSE', message: { text } }),
      signal: AbortSignal.timeout(5000),
    }
  )
}

// ห่อด้วย withUserSendLock (namespace แยกจาก LINE ด้วย prefix "fb:") กันข้อความอื่นจาก
// ลูกค้าคนเดียวกันยิง Send API แทรกกลางระหว่าง retry ของข้อความนี้ (2026-08-05)
async function fbSend(psid: string, text: string) {
  await withUserSendLock(`fb:${psid}`, async () => {
    try {
      let res = await fbSendRequest(psid, text)
      for (const delay of FB_SEND_RETRY_DELAYS_MS) {
        if (res.status !== 429) break
        await new Promise((r) => setTimeout(r, delay))
        res = await fbSendRequest(psid, text)
      }
      // เจอเคสจริง (2026-10-20): log เดิมมีแค่ status/statusText ทั่วไป ไม่พอฟันธงสาเหตุเจาะจง —
      // อ่าน response body ของ Facebook เพิ่ม (มี error.code/error.message ละเอียดกว่า) เป็นแค่การ
      // เก็บข้อมูลเพิ่มเพื่อสืบสาเหตุรอบหน้า ไม่ใช่การแก้ปัญหา ไม่ใช่เนื้อหาลูกค้าจึงไม่ขัดกฎห้าม log
      // เนื้อหาลูกค้า
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw new Error(`${res.status} - ${res.statusText} - ${body}`)
      }
      logChat({ userId: `fb:${psid}`, channel: 'Facebook', role: 'bot', message: text, ts: Date.now() })
    } catch (err) {
      log.error('fb.send_failed', { psid, err: (err as Error).message })
      notifyAdminFacebook(psid, '⚠️ ส่งข้อความหาลูกค้าไม่สำเร็จ กรุณาติดต่อลูกค้าเองด้วยค่ะ').catch(() => {})
      logWebhookError({ userId: `fb:${psid}`, channel: 'facebook', type: 'reply_push_failed', detail: (err as Error).message }).catch(() => {})
    }
  })
}

// ดึง URL สินค้า spenderclub.com จากข้อความ Gemini
function extractProductUrl(text: string): string | null {
  const m = text.match(/https?:\/\/(?:www\.)?spenderclub\.com\/\S+/)
  return m ? m[0].replace(/[).,'"]+$/, '') : null
}

// ส่ง Generic Template card (มี URL สินค้า) — ห่อด้วย withUserSendLock เหมือน fbSend (2026-08-05)
async function fbSendProductCard(psid: string, reply: string, url: string) {
  await withUserSendLock(`fb:${psid}`, async () => {
    const clean = reply.replace(url, '').replace(/\n{2,}/g, '\n').trim()
    const lines = clean.split('\n').map((l: string) => l.trim()).filter(Boolean)
    const title = (lines[0] ?? 'Spender Club').slice(0, 80)
    const subtitle = lines.slice(1).join(' ').slice(0, 200) || title

    await fetch(
      `https://graph.facebook.com/v19.0/me/messages?access_token=${process.env.FACEBOOK_PAGE_ACCESS_TOKEN ?? ''}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: psid },
          message: {
            attachment: {
              type: 'template',
              payload: {
                template_type: 'generic',
                elements: [{
                  title,
                  subtitle,
                  buttons: [
                    { type: 'web_url', url, title: 'ดูรายละเอียด/ราคา' },
                    { type: 'postback', title: 'สอบถามเพิ่มเติม', payload: 'CONTACT_ADMIN' },
                  ],
                }],
              },
            },
          },
        }),
        signal: AbortSignal.timeout(5000),
      }
    ).catch(err => log.error('fb.card_failed', { psid, err: (err as Error).message }))
    logChat({ userId: `fb:${psid}`, channel: 'Facebook', role: 'bot', message: reply, ts: Date.now() })
  })
}

// (เรื่องที่ 104, เฉพาะ Facebook) รวมการส่ง "ประโยคอธิบาย + ลิงก์" ไว้ในฟังก์ชันเดียว — ให้ทุกจุดที่
// เคยส่ง LINE_ADD_FRIEND_URL ตรงๆ (5 จุด: เรื่องที่ 99 x4 + เรื่องที่ 101 x1) เรียกใช้แทน — เดิมส่งแค่
// ลิงก์เดี่ยวๆ ลูกค้าอาจไม่แน่ใจว่าลิงก์นี้คืออะไร — เพิ่มข้อความอธิบายสั้นๆ ก่อน แต่แยกเป็น "ข้อความ
// ต่างหาก" ไม่รวมกับตัวลิงก์ในข้อความเดียวกัน เพื่อไม่ให้กระทบโอกาสได้การ์ดพรีวิวของลิงก์ (ต้องมีแค่
// ลิงก์อย่างเดียวในข้อความถึงจะมีโอกาสได้การ์ด ตามที่ทดสอบไว้ในเรื่องที่ 99) — รวมเป็นฟังก์ชันเดียว
// แทนเขียนซ้ำ 5 จุด กันแก้ข้อความอธิบายแล้วตกหล่นบางจุดในอนาคต
async function sendLineAddFriendLink(psid: string) {
  await fbSend(psid, 'ลูกค้าสามารถแอดไลน์ @spenderclub ได้จากลิงก์ด้านล่างนี้ได้เลยค่ะ')
  await fbSend(psid, LINE_ADD_FRIEND_URL)
}

// ส่ง reply — ส่งเป็นข้อความธรรมดาเสมอ (เรื่องที่ 88, 2026-09-02) — เดิมถ้ามี URL สินค้าจะเปลี่ยนเป็น
// Generic Template card แทน แต่ Facebook บังคับ title/subtitle ห้ามเกิน 80 ตัวอักษร (ขีดจำกัดของแพลตฟอร์ม
// เอง ไม่ใช่ที่โค้ดตั้งเอง) ทำให้คำตอบยาวๆ ของ Gemini ถูกตัดทิ้งไปเงียบๆ โดยลูกค้าไม่รู้ตัว (เจอเคสจริง:
// คำตอบเปรียบเทียบย่านความถี่ที่มีข้อมูลสำคัญตรงส่วนที่ถูกตัด) — เปลี่ยนมาส่งข้อความธรรมดาเสมอ ไม่มีขีดจำกัด
// ความยาวแบบนี้อีก
async function fbSendReply(psid: string, reply: string) {
  await fbSend(psid, reply)
  // (เรื่องที่ 101) ดูรายละเอียดที่คอมเมนต์ของ shouldSendLineLink() ด้านบน
  if (reply.includes('@spenderclub') && await shouldSendLineLink(psid)) {
    await sendLineAddFriendLink(psid)
  }
}

// ส่ง Quick Replies — ห่อด้วย withUserSendLock เหมือน fbSend (2026-08-05)
async function fbSendQuickReplies(
  psid: string,
  text: string,
  buttons: { title: string; payload: string }[]
) {
  await withUserSendLock(`fb:${psid}`, async () => {
    await fetch(
      `https://graph.facebook.com/v19.0/me/messages?access_token=${process.env.FACEBOOK_PAGE_ACCESS_TOKEN ?? ''}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: psid },
          message: {
            text,
            quick_replies: buttons.map(b => ({
              content_type: 'text',
              title: b.title,
              payload: b.payload,
            })),
          },
        }),
        signal: AbortSignal.timeout(5000),
      }
    ).catch(err => log.error('fb.quickreply_failed', { psid, err: (err as Error).message }))
  })
}

// (เรื่องที่ 107, เฉพาะ Facebook, ต่อยอดเรื่องที่ 106) รวมการส่งปุ่มเลือกรุ่นไว้ในฟังก์ชันเดียว —
// เจอเคสจริง: ลูกค้าพิมพ์คำสั้นๆ ตรง keyword พอดี (เช่น "สนใจ", "ราคา") ถูก findExactMatch() ดักจับ
// ตอบก่อนถึง generateReply() เลย ส่งผ่าน fbSend() ตรงๆ คนละจุดกับที่เรื่องที่ 106 แนบปุ่มไว้ (หลัง
// generateReply() เท่านั้น) ทำให้ไม่ได้ปุ่มในเคสนี้ — ดึงรายชื่อปุ่มออกมาเป็นฟังก์ชันกลาง ให้ทั้ง
// จุด exact match และจุด generateReply() เรียกใช้ร่วมกัน กันแก้รายชื่อรุ่นแล้วตกหล่นบางจุดในอนาคต
// (รายชื่อรุ่นต้องอัปเดตเองเวลามีโฆษณาใหม่/เก่าหมดอายุ เหมือนที่เคยระบุไว้ในเรื่องที่ 106)
async function sendModelQuickReplies(psid: string, text: string) {
  await fbSendQuickReplies(psid, text, [
    { title: 'TC-15HW', payload: 'MODEL_TC15HW' },
    { title: 'TC-5M', payload: 'MODEL_TC5M' },
    { title: 'TC-3M', payload: 'MODEL_TC3M' },
    { title: 'TCM-400L', payload: 'MODEL_TCM400L' },
    { title: 'รุ่นอื่นๆ', payload: 'MODEL_OTHER' },
  ])
}

// ตรวจ Facebook signature
function verifySignature(rawBody: string, sig: string | null): boolean {
  const secret = process.env.FACEBOOK_APP_SECRET
  if (!sig || !secret) return false
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  } catch {
    return false
  }
}

// GET — Facebook webhook verification
export async function GET(req: NextRequest) {
  const p = new URL(req.url).searchParams
  if (
    p.get('hub.mode') === 'subscribe' &&
    p.get('hub.verify_token') === process.env.FACEBOOK_VERIFY_TOKEN
  ) {
    log.info('fb.webhook_verified')
    return new Response(p.get('hub.challenge') ?? '', { status: 200 })
  }
  return new Response('Forbidden', { status: 403 })
}

type FbEvent = {
  sender: { id: string }
  message?: {
    mid?: string
    text?: string
    // (เรื่องที่ 85) เพิ่ม sticker_id (optional) — Facebook ส่งสติกเกอร์มาเป็น type:"image" เหมือนรูปจริง
    // ทุกประการ แต่แนบ sticker_id มาด้วยเสมอ (รูปจริงที่ลูกค้าถ่าย/อัปโหลดเองไม่มีฟิลด์นี้) ใช้แยก
    // สติกเกอร์ออกจากรูปภาพจริงก่อนเข้าสู่การวิเคราะห์รูป — ยังไม่เคยยืนยันด้วย log จริงจากระบบนี้เอง
    // อิงจากเอกสาร Facebook Messenger Platform ทั่วไป (ดูเหตุผลเต็มที่จุดตรวจ isStickerAttachment())
    attachments?: Array<{ type: string; payload: { url?: string; sticker_id?: number } }>
    // (เรื่องที่ 89) payload ของปุ่ม quick reply ที่ลูกค้ากด — ใช้แยก "กดปุ่ม" ออกจาก "พิมพ์คำเดียวกันเอง"
    quick_reply?: { payload: string }
  }
  postback?: { payload: string; title: string }
  // (เรื่องที่ 102) ข้อมูลอ้างอิงที่มากับข้อความแรกของบทสนทนา ถ้าลูกค้ากดโฆษณา (Click-to-Messenger)
  // เข้ามา — Facebook จะแนบ ad_id ของโฆษณาที่กดมาด้วย (ต้องเปิด webhook field "messaging_referrals"
  // ที่ Meta for Developers ก่อนถึงจะได้รับ field นี้ — เปิดแล้วเมื่อ 2026-09-08) ยังไม่เคยยืนยันด้วย
  // log จริงว่ามาถึง event นี้จริงหรือมาเป็น event แยกต่างหาก (messaging_referrals event) — เพิ่ม
  // แค่ log ดักจับไว้ดูก่อน ยังไม่มีการนำไปใช้ตอบลูกค้าใดๆ ทั้งสิ้น
  referral?: { ref?: string; ad_id?: string; source?: string; type?: string }
}

// POST — Incoming messages
export async function POST(req: NextRequest) {
  const rawBody = await req.text()

  if (!verifySignature(rawBody, req.headers.get('x-hub-signature-256'))) {
    log.warn('fb.invalid_signature')
    return new Response('Invalid signature', { status: 401 })
  }

  const body = JSON.parse(rawBody) as {
    object: string
    entry: Array<{ messaging: FbEvent[] }>
  }

  if (body.object !== 'page') return NextResponse.json({ ok: true })

  await Promise.all(
    body.entry.flatMap(entry =>
      entry.messaging.map(async (event) => {
        const psid = event.sender.id
        const userId = `fb:${psid}` // prefix แยก namespace จาก LINE
        const startTime = Date.now()

        // กัน Facebook ส่ง event ซ้ำ (retry ตอนเซิร์ฟเวอร์ตอบช้า) — ถ้าเคยประมวลผล message ID นี้แล้ว
        // ข้ามทันที กันตอบลูกค้าซ้ำ 2 รอบ (2026-08-04)
        const messageId = event.message?.mid
        if (messageId) {
          try {
            const isNew = await redis.set(`msgid:${messageId}`, '1', { ex: 120, nx: true })
            if (!isNew) {
              log.info('webhook.duplicate_event_skipped', { messageId })
              return
            }
          } catch { /* Redis ล่ม — ประมวลผลต่อตามปกติ */ }
        }

        try {
          // (เรื่องที่ 102) แค่ดักจับ+บันทึก log ว่า referral (มาจากโฆษณา/ลิงก์ ref) มาถึง event นี้
          // จริงไหม — ยังไม่ตอบ/เปลี่ยนพฤติกรรมบอทเลยแม้แต่นิดเดียว รอดูผล log จริงก่อนตัดสินใจขั้นต่อไป
          if (event.referral) {
            log.info('fb.referral_detected', {
              userId,
              ref: event.referral.ref,
              ad_id: event.referral.ad_id,
              source: event.referral.source,
              type: event.referral.type,
            })
          }

          // --- SESSION GREETING ---
          const thaiHour = (new Date().getUTCHours() + 7) % 24

          // ประกาศวันหยุด (ตั้งค่าได้ที่ /admin/holidays) — บอทยังตอบตามปกติ แค่แนบข้อความแจ้งไปด้วยครั้งแรกของวัน
          let holidayNotice: string | null = null
          try {
            const notice = await getActiveHolidayNotice()
            if (notice) {
              const alreadyNotified = await redis.get(`holiday_notified:${userId}`)
              if (!alreadyNotified) {
                await redis.set(`holiday_notified:${userId}`, '1', { ex: HOLIDAY_NOTIFIED_TTL })
                holidayNotice = notice
              }
            }
          } catch { /* Redis ล่ม — ข้าม */ }

          const greetFirst = await shouldGreet(userId)

          // --- TEXT (ข้ามถ้าเป็น image+caption — IMAGE handler จัดการเอง) ---
          if (event.message?.text && !event.message.attachments?.some(a => a.type === 'image')) {
            const userMessage = event.message.text
            log.info('webhook.message_received', { userId })
            logChat({ userId, channel: 'Facebook', role: 'user', message: userMessage, ts: Date.now() })
            // (เรื่องที่ 98) ห่อทั้งขั้นตอนตั้งแต่อ่าน history จนถึงบันทึก history เสร็จด้วย lock ต่อ
            // user กันข้อความ 2 ข้อความที่พิมพ์ติดกันเร็วมาก (เช่น "ตรง Name" แล้ว "ใช่ครับ" ห่างกัน
            // แค่ 1-2 วิ) ประมวลผลพร้อมกันจนข้อความที่ 2 อ่าน history ก่อนข้อความแรกบันทึกเสร็จ
            // มองไม่เห็นคำตอบ/context ของข้อความแรกเลย — sync กับ line-webhook.ts ดูรายละเอียดที่
            // lib/processingLock.ts (ยังไม่ครอบคลุม POSTBACK handler ด้านล่าง — เห็นชอบแยกต่างหาก
            // เฉพาะ TEXT ตามเคสจริงที่เจอ)
            await withUserProcessingLock(userId, async () => {
            let history = await getHistory(userId)
            const handoffMsg = getHandoffMessage()

            // (เรื่องที่ 103) ลูกค้าใหม่ (ยังไม่มี history เลย) ที่มาจากโฆษณาที่รู้จัก (ad_id ตรงกับ
            // AD_ID_PRODUCT_MAP) — แทรกบันทึกบริบทเงียบๆ เข้า history ก่อนเท่านั้น ไม่ทักทายลูกค้า
            // เพิ่มเอง ปล่อยให้ Gemini ใช้บริบทนี้ตอบคำถามกำกวมที่ตามมาเอง (เช่น "ราคาเท่าไหร่")
            // เช็ค history.length === 0 กันแทรกซ้ำถ้าลูกค้าคุยไปแล้วก่อนหน้า
            const adProduct = event.referral?.ad_id ? AD_ID_PRODUCT_MAP[event.referral.ad_id] : undefined
            if (adProduct && history.length === 0) {
              history = [{ role: 'model', text: `[ลูกค้ามาจากโฆษณาสินค้า ${adProduct}]` }]
              await saveHistoryExtended(userId, history)
              log.info('fb.ad_context_injected', { userId, adProduct })
            }

            // ชั้น 2: rate limit — กัน spam ยิงรัว
            try {
              const [rate] = await redis.pipeline()
                .incr(`msg_rate:${userId}`)
                .expire(`msg_rate:${userId}`, MSG_RATE_TTL)
                .exec() as [number, number]
              if (rate > MSG_RATE_LIMIT) {
                if (rate === MSG_RATE_LIMIT + 1) {
                  await fbSend(psid, 'รอสักครู่นะคะ น้องใจดีกำลังอ่านข้อความค่ะ 🙏')
                  log.info('fb.reply.rate_limit_warned', { userId, rate })
                } else {
                  log.info('fb.reply.rate_limited', { userId, rate })
                }
                return
              }
            } catch { /* Redis ล่ม — ข้าม */ }

            // ตรวจ schedule — ถ้าอยู่ในช่วงปิดบอท ไม่ตอบ (แอดมินดูแลเอง)
            // (ยกเลิกเรื่องที่ 39, 2026-08-10 — เดิมเคยเก็บข้อความลูกค้าไว้ใน history ระหว่างปิดบอทเพื่อ
            // ให้บอทดึงมาต่อเวลาเปิดใหม่ แต่เจอปัญหาจริง: แอดมินมักคุยจบเรื่องกับลูกค้าเองนอกระบบไปแล้ว
            // ระหว่างปิดบอท พอบอทเปิดกลับไปหยิบ history เก่าที่ยังไม่หมดอายุมาต่อ ทำให้ดึงเรื่องที่จบไปแล้ว
            // กลับมาคุยซ้ำ — กลับไปเงียบเฉยๆ ไม่บันทึกอะไรเหมือนก่อนเรื่องที่ 39 ทุกประการ)
            if (await isScheduledOff('fb')) {
              log.info('fb.reply.scheduled_off', { userId })
              return
            }

            // ลูกค้ากด [สเปค/ฟังก์ชัน] จาก image quick reply — เดิมโหลดรูปที่เก็บไว้มา OCR+ค้นเว็บซ้ำ
            // ทั้งที่ชื่อรุ่นถูกอ่านไปแล้วตอนจำแนก Type F ครั้งแรก (เรื่องที่ 87, 2026-09-02) — เปลี่ยนมา
            // อ่านชื่อรุ่นที่เก็บไว้ (fb_img_product:) แล้วส่งเข้า flow ข้อความปกติแทน ไม่ต้องโหลด/OCR รูปซ้ำ
            if (userMessage === 'สเปค/ฟังก์ชัน') {
              let ocrProduct: string | null = null
              try {
                ocrProduct = await redis.get<string>(`fb_img_product:${userId}`)
                await redis.del(`fb_img_product:${userId}`)
                await redis.del(`fb_img_list:${userId}`)
              } catch { /* Redis ล่ม */ }

              if (ocrProduct) {
                if (holidayNotice) await fbSend(psid, holidayNotice)
                const queryText = `สอบถามสเปกและฟังก์ชันการใช้งาน ${ocrProduct}`
                try {
                  const faqText = await fetchFAQ()
                  const geminiControllerSpec = new AbortController()
                  const geminiTimeoutIdSpec = setTimeout(() => geminiControllerSpec.abort(), 20000)
                  const reply = await generateReply(queryText, faqText, history, handoffMsg, 'facebook', geminiControllerSpec.signal)
                    .catch(() => GEMINI_UNAVAILABLE)
                  clearTimeout(geminiTimeoutIdSpec)
                  const finalReply = (reply === NOT_FOUND || reply.includes(OUT_OF_DOMAIN) || reply === GEMINI_UNAVAILABLE)
                    ? UNAVAILABLE_MSG : reply
                  await fbSendReply(psid, finalReply)
                  await saveHistoryExtended(userId, [...history, { role: 'user', text: queryText }, { role: 'model', text: finalReply }])
                  log.info('fb.image_spec.sent', { userId, latencyMs: Date.now() - startTime })
                } catch (err) {
                  log.error('fb.image_spec.failed', { userId, err: (err as Error).message })
                  await fbSend(psid, UNAVAILABLE_MSG)
                }
                return
              }
              // ไม่มีชื่อรุ่นเก็บไว้ (TTL หมด/Redis ล่ม) → ตกลงไป FAQ flow ปกติ
            }

            // Holiday notice (ส่งก่อน reply)
            if (holidayNotice) await fbSend(psid, holidayNotice)

            // Greeting — ทักทายครั้งแรก (24h)
            if (greetFirst) await fbSend(psid, getWelcomeMessage())

            // Pre-handoff state
            let pendingTrigger: string | null = null
            try {
              pendingTrigger = await redis.getdel<string>(`pre_handoff:${userId}`)
            } catch { /* Redis ล่ม */ }

            if (pendingTrigger !== null) {
              const lastBot = [...history].reverse().find(t => t.role === 'model')
              if (!lastBot?.text?.includes('กรุณาแจ้งรายละเอียด')) {
                log.info('fb.handoff.stale_key_ignored', { userId })
                pendingTrigger = null
              }
            }

            if (pendingTrigger !== null) {
              // (เรื่องที่ 42) ไม่ notifyAdminFacebook() อีกต่อไปสำหรับ pre-handoff trigger — แอดมิน
              // เช็คแชทเองเป็นปกติอยู่แล้ว เหมือนที่ตัดสินใจไว้กับ HANDOFF sentinel (เรื่องที่ 37) และ
              // Type D fallback ฝั่งรูปภาพ (เรื่องที่ 35) — ให้สม่ำเสมอกันทั้งหมด redis state คงเดิม
              try {
                await Promise.all([
                  redis.set(`routed:${userId}`, '1', { ex: 300 }),
                  redis.del(`handoff_notified:${userId}`),
                ])
              } catch (stateErr) {
                log.error('fb.handoff.state_failed', { err: (stateErr as Error).message, userId })
              }
              await fbSend(psid, handoffMsg)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: handoffMsg }])
              log.info('fb.handoff.after_pre_handoff', { userId, latencyMs: Date.now() - startTime })
              return
            }

            // "ขอเจ้าของ" นอกเวลาทำการ — ไม่ handoff เลย ตอบข้อความนอกเวลาแทน
            if (isOwnerRequest(userMessage) && (thaiHour >= 18 || thaiHour < 8)) {
              await fbSend(psid, OWNER_REQUEST_OFF_HOURS_MSG)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: OWNER_REQUEST_OFF_HOURS_MSG }])
              log.info('fb.handoff.owner_request_off_hours', { userId })
              return
            }

            if (shouldHandoffImmediate(userMessage) || isOwnerRequest(userMessage)) {
              let alreadyRouted = false
              try { alreadyRouted = !!(await redis.get(`routed:${userId}`)) } catch { /* */ }

              if (alreadyRouted) {
                try {
                  const [count] = await redis.pipeline()
                    .incr(`handoff_notified:${userId}`)
                    .expire(`handoff_notified:${userId}`, 10 * 60)
                    .exec() as [number, number]
                  if (count === 1) {
                    await fbSend(psid, 'แอดมินจะติดต่อกลับในเวลาทำการนะคะ 🙏\n🕐 เวลาทำการ 08:00–17:00 น. (จันทร์–เสาร์)')
                    log.info('fb.handoff.already_routed_ack', { userId })
                  } else {
                    log.info('fb.handoff.already_routed_silent', { userId, count })
                  }
                } catch { /* Redis ล่ม */ }
                return
              }

              try {
                await redis.set(`pre_handoff:${userId}`, userMessage, { ex: PRE_HANDOFF_TTL })
              } catch { log.warn('fb.handoff.save_failed', { userId }) }

              const preHandoffQ = 'กรุณาแจ้งรายละเอียดที่ต้องการให้แอดมินช่วยด้วยนะคะ เพื่อให้ดูแลได้ถูกต้องค่ะ'
              await fbSend(psid, preHandoffQ)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: preHandoffQ }])
              log.info('fb.handoff.pre_handoff_question', { userId, latencyMs: Date.now() - startTime })
              return
            }

            // ลูกค้ากดปุ่ม [เข้ากลุ่ม]/[ลบกลุ่ม] จาก group-intent fallback quick reply (เรื่องที่ 89,
            // 2026-09-02 — ปรับข้อความคำถามที่แนบปุ่มมาใน เรื่องที่ 90 ให้ถามกลางๆ ก่อนแทนฟันธงทันที
            // แต่ handler นี้ไม่เปลี่ยน) — ต่างจาก isSpendernetworkRequest() ด้านล่างตรงที่รู้แน่ชัดว่า
            // ลูกค้ามีเจตนาจริง (ไม่ใช่แค่ข้อความกำกวมที่ยังไม่รู้ว่าต้องการอะไร) จึง notifyAdminFacebook()
            // ล่วงหน้า กันลูกค้าหลุดหายเงียบๆ ถ้าไม่กดแอดไลน์เอง — ตอนนี้เป็นจุดแรกที่ลูกค้าเห็นข้อความ
            // ชี้ทาง LINE เต็มรูปแบบ (getSpendernetworkRedirectMessage()) เพราะข้อความก่อนหน้าเปลี่ยนเป็น
            // ถามกลางๆ แล้ว — เช็คจาก quick_reply payload เท่านั้น (ไม่ใช่ข้อความ) เพื่อไม่กระทบลูกค้าที่
            // พิมพ์คำเดียวกันมาเอง (ยังไหลเข้า isSpendernetworkRequest() ตามพฤติกรรมเดิมทุกประการ ไม่
            // notifyAdminFacebook เหมือนเดิม)
            const groupIntentPayload = event.message?.quick_reply?.payload
            if (groupIntentPayload === 'GROUP_JOIN' || groupIntentPayload === 'GROUP_REMOVE') {
              const action = groupIntentPayload === 'GROUP_JOIN' ? 'เข้ากลุ่ม' : 'ลบกลุ่ม'
              notifyAdminFacebook(psid, `⚠️ ลูกค้าต้องการ${action} (กดปุ่มยืนยันแล้ว) รบกวนติดตามทาง LINE ด้วยค่ะ`).catch(() => {})
              const redirectMsg = getSpendernetworkRedirectMessage()
              await fbSend(psid, redirectMsg)
              await sendLineAddFriendLink(psid)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: redirectMsg }])
              log.info('fb.group_intent.button_tapped', { userId, action })
              return
            }

            // เรื่อง Spendernetwork (เข้า/ลบ/เพิ่มกลุ่มสาธารณะ ฯลฯ) — ชี้ทางไป LINE ทันที ข้ามค้น FAQ/Gemini
            // ไปเลย เพราะเป็นเรื่องเฉพาะบัญชี/เฉพาะเครื่องที่ FAQ ตอบแทนไม่ได้อยู่ดี ไม่ใช่ handoff จริง
            // (ไม่ set routed/takeover, ไม่ notifyAdminFacebook เพราะยังไม่มีข้อมูลอะไรให้แอดมินดำเนินการ)
            // เฉพาะ Facebook เท่านั้น — ตรวจด้วย isSpendernetworkRequest() แยกจาก lib/handoff.ts
            // ไม่กระทบ LINE เลย (2026-08-01)
            if (isSpendernetworkRequest(userMessage)) {
              try {
                const [count] = await redis.pipeline()
                  .incr(`spendernetwork_notified:${userId}`)
                  .expire(`spendernetwork_notified:${userId}`, 10 * 60)
                  .exec() as [number, number]
                if (count === 1) {
                  const redirectMsg = getSpendernetworkRedirectMessage()
                  await fbSend(psid, redirectMsg)
                  await sendLineAddFriendLink(psid)
                  await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: redirectMsg }])
                  log.info('fb.spendernetwork.redirected', { userId })
                } else {
                  log.info('fb.spendernetwork.redirect_suppressed', { userId, count })
                }
              } catch {
                const redirectMsg = getSpendernetworkRedirectMessage()
                await fbSend(psid, redirectMsg)
                await sendLineAddFriendLink(psid)
              }
              return
            }

            // ชั้น 1: กันถามซ้ำเป๊ะ — เทียบ "คำถามลูกค้า" ไม่ใช่ "คำตอบบอท" เช็คก่อน findExactMatch()
            // ด้วย (ไม่ใช่แค่ก่อน Gemini) เพราะ findExactMatch() เองก็ไม่มีระบบกันซ้ำเลย — คำถามที่ตรง
            // keyword ในชีต (เช่น "สอบถามเพิ่มเติม") จะตอบซ้ำเป๊ะไปเรื่อยๆ ไม่มีวันเงียบถ้าไม่กันตรงนี้ก่อน
            // (เรื่องที่ 93) เจอเคสจริง: ลูกค้าตอบ "ใช่ครับ" ยืนยัน 2 คำถามที่ต่างกัน (ยืนยันรูปกลุ่ม แล้ว
            // ยืนยันธุรกรรม IMEI+กลุ่มเต็ม) ข้อความลูกค้าตรงกันเป๊ะทั้ง 2 ครั้ง แต่เป็นคนละคำถามของบอทเลย —
            // กลไกเดิมเทียบแค่ข้อความลูกค้าอย่างเดียว เข้าใจผิดว่าถามซ้ำ ตัดจบด้วย reminder แทนที่จะ
            // ประมวลผลการยืนยันจริง — เพิ่มเช็ค "คำถามบอทก่อนหน้า" ควบคู่ไปด้วย ต้องตรงทั้งคู่ถึงจะนับว่าซ้ำจริง
            const lastBotTurn = [...history].reverse().find(t => t.role === 'model')?.text
            try {
              const lastQuestion = await redis.get<string>(`last_question:${userId}`)
              const lastBotQuestion = await redis.get<string>(`last_bot_question:${userId}`)
              if (lastQuestion && lastQuestion === userMessage && lastBotQuestion === (lastBotTurn ?? '')) {
                const [repeatCount] = await redis.pipeline()
                  .incr(`repeat_count:${userId}`)
                  .expire(`repeat_count:${userId}`, LAST_ANSWER_TTL)
                  .exec() as [number, number]
                if (repeatCount === 1) {
                  const reminder = 'ข้อมูลเดิมตามที่แจ้งไปนะคะ ไม่ทราบว่ามีอะไรให้น้องใจดีช่วยเพิ่มเติมไหมคะ 😊'
                  await fbSend(psid, reminder)
                  await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: reminder }])
                  log.info('fb.reply.duplicate_reminded', { userId })
                } else {
                  log.info('fb.reply.duplicate_suppressed', { userId, repeatCount })
                }
                return
              }
            } catch { /* Redis ล่ม — ดำเนินการต่อปกติ */ }

            // Exact keyword match — คำถามง่าย/ชัดเจนตรงกับชีต ตอบทันทีไม่ผ่าน Gemini
            const exactMatch = await findExactMatch(userMessage, lastBotTurn)
            if (exactMatch) {
              try {
                await redis.set(`last_question:${userId}`, userMessage, { ex: LAST_ANSWER_TTL })
                await redis.set(`last_bot_question:${userId}`, lastBotTurn ?? '', { ex: LAST_ANSWER_TTL })
                await redis.del(`repeat_count:${userId}`)
              } catch { /* Redis ล่ม */ }
              // (ยกเลิกเรื่องที่ 106/107, เฉพาะ Facebook, 2026-10-03) เจอเคสจริง: ลูกค้าพิมพ์ "สนใจ"/
              // "ราคา" แล้วไม่ได้คำตอบเลยแม้แต่ตัวอักษรเดียว (เงียบสนิท ไม่มี error log ด้วย) —
              // ตรวจพบว่า sendModelQuickReplies()/fbSendQuickReplies() ไม่เช็ค res.ok เลย ถ้า Facebook
              // ปฏิเสธ request (4xx) จะไม่ throw จึงไม่มีทาง fallback หรือ log อะไรเกิดขึ้นเลย — ย้อนกลับ
              // มาใช้ fbSend() ธรรมดาที่มี res.ok check อยู่แล้วไปก่อน ระหว่างยังไม่ได้แก้
              // fbSendQuickReplies() ให้เช็ค response จริง
              await fbSend(psid, exactMatch)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: exactMatch }])
              log.info('fb.exact_match.sent', { userId, latencyMs: Date.now() - startTime })
              return
            }

            // ลูกค้ายืนยันสั่งซื้อ — ตอบตามเวลาทำการ ไม่ผ่าน Gemini
            if (isOrderConfirmMessage(userMessage)) {
              const isOffHours = thaiHour >= 18 || thaiHour < 8
              if (isOffHours) {
                await fbSend(psid, ORDER_CONFIRM_OFF_HOURS_MSG)
                await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: ORDER_CONFIRM_OFF_HOURS_MSG }])
                log.info('fb.order_confirm.off_hours', { userId })
                return
              }

              let alreadyReplied = false
              try {
                alreadyReplied = !!(await redis.get(`order_confirm:${userId}`))
              } catch { /* Redis ล่ม */ }

              if (alreadyReplied) {
                log.info('fb.order_confirm.suppressed', { userId })
                return
              }

              try {
                await redis.set(`order_confirm:${userId}`, '1', { ex: ORDER_CONFIRM_TTL })
              } catch { /* Redis ล่ม */ }
              await fbSend(psid, ORDER_CONFIRM_WAIT_MSG)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: ORDER_CONFIRM_WAIT_MSG }])
              log.info('fb.order_confirm.wait_reply', { userId })
              return
            }


            // (เรื่องที่ 72) sync กับ line-webhook.ts — เดิม fetchFAQ() ที่นี่ไม่มี try/catch ของตัวเอง
            // ทำให้ error ทะลุไปถึง catch-all นอกสุดซึ่งไม่บันทึก history แยกจับเฉพาะจุดนี้ต่างหาก
            // ให้ผลเหมือน GEMINI_UNAVAILABLE ทุกประการ (เรื่องที่ 65)
            let faqText: string
            try {
              faqText = await fetchFAQ()
            } catch (err) {
              log.error('fb.faq.fetch_failed', { err: (err as Error).message, userId })
              // (เรื่องที่ 82) sync กับ line-webhook.ts — ดูเหตุผลเต็มที่นั่น
              logWebhookError({ userId, channel: 'facebook', type: 'faq_fetch_timeout', detail: (err as Error).message }).catch(() => {})
              await fbSend(psid, DEFAULT_REPLY)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: DEFAULT_REPLY }])
              return
            }
            const geminiController = new AbortController()
            // (เรื่องที่ 80) sync กับ line-webhook.ts — ดูเหตุผลเต็มที่นั่น
            const geminiTimeoutId = setTimeout(() => geminiController.abort(), 30000)
            let geminiFailReason: string | null = null
            const reply = await generateReply(userMessage, faqText, history, handoffMsg, 'facebook', geminiController.signal)
              .catch((err) => {
                geminiFailReason = (err as Error).message
                log.error('fb.gemini.failed', { err: geminiFailReason, userId })
                return GEMINI_UNAVAILABLE
              })
            clearTimeout(geminiTimeoutId)

            // Gemini ไม่ตอบทัน (timeout, 429, 503)
            if (reply === GEMINI_UNAVAILABLE) {
              await fbSend(psid, UNAVAILABLE_MSG)
              // (เรื่องที่ 65) เดิมจุดนี้ไม่เรียก saveHistoryExtended() เลย ทำให้ข้อความที่ลูกค้าเพิ่ง
              // พิมพ์ไปหายจาก history ทันทีที่ Gemini พลาด — sync กับ line-webhook.ts
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: UNAVAILABLE_MSG }])
              log.info('fb.reply.gemini_unavailable', { userId })
              logWebhookError({ userId, channel: 'facebook', type: 'gemini_text_timeout', detail: geminiFailReason ?? 'unknown' }).catch(() => {})
              return
            }

            // CANCEL_IMEI — ลูกค้ายกเลิก IMEI protocol
            if (reply === 'CANCEL_IMEI') {
              const cancelMsg = 'ยกเลิกรายการแล้วค่ะ มีอะไรให้น้องใจดีช่วยอีกไหมคะ'
              await fbSend(psid, cancelMsg)
              await saveHistoryExtended(userId, [])
              log.info('fb.imei.cancelled', { userId })
              return
            }

            // HANDOFF / HANDOFF: — Gemini ส่งต่อแอดมิน (IMEI confirm หรือ repair)
            // ค้นหา "HANDOFF:" ที่ไหนก็ได้ในข้อความ (ไม่ anchor ที่ต้น) เพราะ Gemini บางครั้งใส่ประโยค
            // นำหน้ามาก่อน "HANDOFF:" ทั้งที่ prompt สั่งห้ามไว้ — เดิมใช้ startsWith('HANDOFF') ทำให้เคส
            // แบบนี้หลุดไปทั้งก้อน (ข้อความดิบ + "HANDOFF: ...") ให้ลูกค้าเห็นตรงๆ แทนที่จะถูกแทนด้วย
            // handoffMsg (เจอบั๊กจริงจาก screenshot ลูกค้า 2026-08-07)
            if (reply === 'HANDOFF' || reply.toUpperCase().includes('HANDOFF:')) {
              const summary = reply.replace(/^[\s\S]*?HANDOFF:?\s*/i, '').trim() || 'ลูกค้าต้องการติดต่อแอดมิน'
              // self_repair_protocol ส่ง "...HANDOFF: ขอวิธีทำเอง | ..." มาเฉพาะกรณีถามวิธีทำเอง (ไม่ใช่แจ้งเครื่องเสีย)
              // imei_protocol ส่ง "...| IMEI: ... | ..." — เรื่อง Spendernetwork ให้ชี้ทางไป LINE แทนรอแอดมินทาง Facebook (2026-07-31)
              // repair_protocol ส่ง "...HANDOFF: ซ่อม/เคลม | รุ่น: ... | อาการ: ..." — ตกมาที่ else นี้เท่านั้น
              // (เรื่องที่ 76) ต่อท้าย handoffMsg เดิมด้วยทางเลือกแอดไลน์ (ไม่แทนที่ handoffMsg เอง)
              // เผื่อลูกค้าอยากให้ช่างเทคนิคทาง LINE ดูแลต่อเนื่องเร็วกว่ารอแอดมิน Facebook — เฉพาะ
              // Facebook เท่านั้น ไม่แตะ line-webhook.ts เพราะ LINE อยู่ในระบบที่ทีมซ่อมดูแลอยู่แล้ว
              const isDiy = /HANDOFF:\s*ขอวิธีทำเอง/i.test(reply)
              const replyMsg = isDiy
                ? 'กรุณารอเจ้าหน้าที่เพื่อทำการตรวจสอบและแนะนำวิธีให้อีกครั้งนะคะ'
                : summary.includes('IMEI:')
                ? getSpendernetworkRedirectMessage()
                : `${handoffMsg}\n\nเพื่อให้ช่างเทคนิคสามารถดูแลและติดตามปัญหาได้อย่างครบถ้วน สามารถแอดไลน์ @spenderclub ได้เลยนะคะ 😊`

              // (เรื่องที่ 64) เดิม path นี้ส่ง replyMsg เต็มซ้ำทุกครั้งไม่จำกัดรอบ ไม่เช็ค alreadyRouted
              // เลยต่างจาก path shouldHandoffImmediate ข้างบนที่มีระบบกันซ้ำ (routed/handoff_notified)
              // อยู่แล้ว — ต่อยอด mechanism เดิมให้ path นี้ใช้ด้วย ไม่สร้างกลไกใหม่ (sync กับ line-webhook.ts)
              let alreadyRouted = false
              try {
                alreadyRouted = !!(await redis.get(`routed:${userId}`))
              } catch { /* Redis ล่ม */ }

              if (alreadyRouted) {
                try {
                  const [count] = await redis.pipeline()
                    .incr(`handoff_notified:${userId}`)
                    .expire(`handoff_notified:${userId}`, 10 * 60)
                    .exec() as [number, number]
                  if (count === 1) {
                    await fbSend(psid, 'แอดมินจะรีบติดต่อกลับในเวลาทำการนะคะ 🙏\n🕐 เวลาทำการ 08:00–17:00 น. (จันทร์–เสาร์)')
                    log.info('fb.handoff.already_routed_ack', { userId })
                  } else {
                    log.info('fb.handoff.already_routed_silent', { userId, count })
                  }
                } catch { /* Redis ล่ม */ }
                return
              }

              // (เรื่องที่ 37) ไม่ notifyAdminFacebook() อีกต่อไปสำหรับ handoff ข้อความล้วน — แอดมินเช็คแชทเองเป็นปกติ
              // อยู่แล้ว เหมือนที่ตัดสินใจไว้กับ Type D fallback ฝั่งรูปภาพ (เรื่องที่ 35) — notifyAdminFacebook()
              // เองยังไม่ได้แตะ ยังใช้อยู่ที่ Type E/G/F+สต็อก ฝั่งรูปภาพตามปกติ (line 701/711/738/747)
              try {
                await Promise.all([
                  redis.set(`routed:${userId}`, '1', { ex: 300 }),
                  redis.del(`handoff_notified:${userId}`),
                ])
              } catch (stateErr) {
                log.error('fb.handoff.state_failed', { err: (stateErr as Error).message, userId })
              }
              await fbSend(psid, replyMsg)
              if (!isDiy) await sendLineAddFriendLink(psid)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: replyMsg }])
              log.info('fb.handoff.imei_confirmed', { userId, latencyMs: Date.now() - startTime, summary })
              return
            }

            // ชั้น 3: out-of-domain/nonsense — ตอบครั้งแรก เงียบถ้าซ้ำใน 10 นาที
            if (reply.includes(OUT_OF_DOMAIN)) {
              let nonsenseCount = 0
              try {
                const [count] = await redis.pipeline()
                  .incr(`nonsense_count:${userId}`)
                  .expire(`nonsense_count:${userId}`, NONSENSE_TTL)
                  .exec() as [number, number]
                nonsenseCount = count
              } catch { /* Redis ล่ม */ }
              if (nonsenseCount <= 1) {
                await fbSend(psid, OUT_OF_DOMAIN_MSG)
                await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: OUT_OF_DOMAIN_MSG }])
                log.info('fb.reply.out_of_domain', { userId })
              } else {
                log.info('fb.reply.nonsense_suppressed', { userId, nonsenseCount })
              }
              return
            }

            if (reply === NOT_FOUND) {
              // เจอเคสจริง (2026-10-22): ลูกค้าถามคำถามเดิมซ้ำเป๊ะทันทีหลังเพิ่งตอบสำเร็จไปแล้ว (เช่น
              // กดปุ่มจากโฆษณาซ้ำ) Gemini กลับตอบ [NOT_FOUND] อย่างไม่คงที่ (non-deterministic) ทั้งที่
              // เพิ่งตอบถูกไปหมาดๆ ทำให้ไหลไป retry/handoff ลูกค้าสับสนทั้งที่คำตอบมีอยู่แล้ว — last_question
              // เก็บคำถามล่าสุดที่เคยตอบสำเร็จไว้อยู่แล้ว (ไม่ต้องสร้างคีย์ใหม่) เช็คตรงนี้ก่อนเพื่อสกัดเคสนี้
              // ออกก่อนเข้า retry/handoff เดิม — ไม่กระทบ NOT_FOUND ที่ไม่เคยตอบสำเร็จมาก่อนเลย
              try {
                const lastSuccessQuestion = await redis.get<string>(`last_question:${userId}`)
                if (lastSuccessQuestion && lastSuccessQuestion === userMessage) {
                  // (2026-10-25) กันตอบซ้ำวนลูปถ้าลูกค้าถามซ้ำหลายรอบติดกัน — ใช้ repeat_count ร่วมกับ
                  // เรื่องที่ 93 (คีย์เดียวกัน ไม่ชนกันเพราะคนละเงื่อนไขเข้าเคสนี้) ครั้งแรกส่งเตือน ครั้งต่อไปเงียบ
                  const [repeatCount] = await redis.pipeline()
                    .incr(`repeat_count:${userId}`)
                    .expire(`repeat_count:${userId}`, LAST_ANSWER_TTL)
                    .exec() as [number, number]
                  if (repeatCount === 1) {
                    const reminder = 'ข้อมูลเดิมตามที่แจ้งไปนะคะ ไม่ทราบว่ามีอะไรให้น้องใจดีช่วยเพิ่มเติมไหมคะ 😊'
                    await fbSend(psid, reminder)
                    await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: reminder }])
                    log.info('fb.not_found.repeat_of_success_suppressed', { userId })
                  } else {
                    log.info('fb.not_found.repeat_of_success_silent', { userId, repeatCount })
                  }
                  return
                }
              } catch { /* Redis ล่ม — ดำเนินการต่อปกติ */ }

              // ค้นชีต + ค้นเว็บไม่เจอ (NOT_FOUND) + ข้อความมี deferred handoff trigger
              // → ขอรายละเอียดก่อน 1 รอบแล้วค่อย handoff (ข้าม retry 2 รอบปกติ)
              if (shouldHandoffDeferred(userMessage)) {
                try {
                  await redis.set(`pre_handoff:${userId}`, userMessage, { ex: PRE_HANDOFF_TTL })
                } catch { log.warn('fb.handoff.save_failed', { userId }) }

                const preHandoffQ = 'กรุณาแจ้งรายละเอียดที่ต้องการให้แอดมินช่วยด้วยนะคะ เพื่อให้ดูแลได้ถูกต้องค่ะ'
                await fbSend(psid, preHandoffQ)
                await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: preHandoffQ }])
                log.info('fb.handoff.deferred_after_not_found', { userId, latencyMs: Date.now() - startTime })
                return
              }

              try {
                const retryKey = `retry:${userId}`
                const hasRetried = await redis.get(retryKey)
                if (hasRetried) {
                  await redis.del(retryKey)
                  await fbSend(psid, handoffMsg)
                  await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: handoffMsg }])
                } else {
                  await redis.set(retryKey, '1', { ex: RETRY_TTL })
                  const retryMsg = 'ขออภัยค่ะ ไม่พบข้อมูลในระบบ สามารถติดต่อแอดมินหรือช่างเทคนิคได้ในเวลาทำการ 08:00–17:00 น. ค่ะ'
                  await fbSend(psid, retryMsg)
                  await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: retryMsg }])
                  try {
                    await redis.lpush('unanswered_log', JSON.stringify({ ts: new Date().toISOString(), userId, question: userMessage }))
                    await redis.ltrim('unanswered_log', 0, 499)
                  } catch { /* Redis ล่ม — ข้าม */ }
                }
              } catch {
                await fbSend(psid, handoffMsg)
              }
              return
            }

            // เจอเคสจริง (2026-10-24, sync กับเรื่องที่ 111) — คนละเส้นทางกับ NOT_FOUND: Gemini ตอบ
            // handoffMsg ตรงๆ ผ่าน <out_of_scope_triggers> อย่างไม่คงที่ (non-deterministic) ให้คำถามที่
            // เพิ่งตอบสำเร็จไปแล้ว (ยืนยันจากรายงานจริง: ถามซ้ำครั้งที่ 2 ได้ handoffMsg ครั้งที่ 3 ได้
            // "รับทราบค่ะ" จากกลไก last_bot_reply dedup ด้านล่าง ซึ่งทำงานได้เฉพาะตอน reply ไม่ใช่
            // NOT_FOUND เท่านั้น ยืนยันว่า reply ของทั้ง 2 ครั้งไม่ใช่ NOT_FOUND) — เช็คแบบเดียวกับเรื่องที่
            // 111 ก่อน last_question ถูกเขียนทับด้วยคำถามรอบนี้
            if (reply === handoffMsg) {
              try {
                const lastSuccessQuestion = await redis.get<string>(`last_question:${userId}`)
                if (lastSuccessQuestion && lastSuccessQuestion === userMessage) {
                  // (2026-10-25) กันตอบซ้ำวนลูปถ้าลูกค้าถามซ้ำหลายรอบติดกัน — ใช้ repeat_count ร่วมกับ
                  // เรื่องที่ 93 (คีย์เดียวกัน ไม่ชนกันเพราะคนละเงื่อนไขเข้าเคสนี้) ครั้งแรกส่งเตือน ครั้งต่อไปเงียบ
                  const [repeatCount] = await redis.pipeline()
                    .incr(`repeat_count:${userId}`)
                    .expire(`repeat_count:${userId}`, LAST_ANSWER_TTL)
                    .exec() as [number, number]
                  if (repeatCount === 1) {
                    const reminder = 'ข้อมูลเดิมตามที่แจ้งไปนะคะ ไม่ทราบว่ามีอะไรให้น้องใจดีช่วยเพิ่มเติมไหมคะ 😊'
                    await fbSend(psid, reminder)
                    await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: reminder }])
                    log.info('fb.handoff.repeat_of_success_suppressed', { userId })
                  } else {
                    log.info('fb.handoff.repeat_of_success_silent', { userId, repeatCount })
                  }
                  return
                }
              } catch { /* Redis ล่ม — ดำเนินการต่อปกติ */ }
            }

            // จำคำถามล่าสุดไว้เทียบซ้ำรอบหน้า (เฉพาะตอบสำเร็จ — HANDOFF/NOT_FOUND ฯลฯ ไม่นับ)
            try {
              await redis.set(`last_question:${userId}`, userMessage, { ex: LAST_ANSWER_TTL })
              await redis.set(`last_bot_question:${userId}`, lastBotTurn ?? '', { ex: LAST_ANSWER_TTL })
              await redis.del(`repeat_count:${userId}`)
            } catch { /* Redis ล่ม — ส่งปกติ */ }

            // กันบอทตอบข้อความเดิมซ้ำติดกัน (เช่น IMEI confirm ถามซ้ำเพราะลูกค้าตอบไม่ตรงเงื่อนไข,
            // group-intent fallback ซ้ำ) — เทียบกับคำตอบ "รอบติดกันล่าสุด" เท่านั้น ถ้าตรงเป๊ะสลับเป็น
            // ข้อความสั้นแทนไม่ให้ดูเหมือนบอทค้าง (2026-08-01)
            let finalReply = reply
            try {
              const lastBotReply = await redis.get<string>(`last_bot_reply:${userId}`)
              await redis.set(`last_bot_reply:${userId}`, reply, { ex: LAST_ANSWER_TTL })
              if (lastBotReply && lastBotReply === reply) finalReply = 'รับทราบค่ะ 🙏'
            } catch { /* Redis ล่ม — ส่งปกติ */ }

            // (เรื่องที่ 89, ปรับข้อความ+เงื่อนไขตรวจจับใน เรื่องที่ 90) ข้อความ group-intent fallback
            // (ข้อความกำกวมเรื่องกลุ่ม ไม่มีคำขอชัดเจน จาก guardrail ใน lib/prompts.ts) — เดิมฟันธงว่า
            // เป็นเรื่อง Spender Network ทันที ทำให้ลูกค้างงว่าทำไมถูกชี้ไป LINE ทั้งที่ยังไม่ได้ถามอะไร
            // เปลี่ยนเป็นถามกลางๆ ก่อน + แนบปุ่มให้เลือก ตรวจจากข้อความเฉพาะที่ใช้จุดเดียวในระบบ
            // (ยืนยันด้วย grep แล้วว่าไม่ซ้ำกับคำตอบอื่นเลย)
            if (finalReply.includes('ลูกค้าต้องการสอบถามข้อมูลเรื่องไหนคะ')) {
              await fbSendQuickReplies(psid, finalReply, [
                { title: 'เข้ากลุ่ม', payload: 'GROUP_JOIN' },
                { title: 'ลบกลุ่ม', payload: 'GROUP_REMOVE' },
                { title: 'สอบเรื่องอื่นๆ', payload: 'GROUP_OTHER' },
              ])
            } else {
              // (ยกเลิกเรื่องที่ 106/107, เฉพาะ Facebook, 2026-10-03 — ดูรายละเอียดที่คอมเมนต์จุด
              // exact match ด้านบน) เคยแนบปุ่มเลือกรุ่นที่นี่ด้วยเงื่อนไขเดียวกัน แต่เจอเคสจริงลูกค้า
              // ไม่ได้คำตอบเลยเพราะ fbSendQuickReplies() ไม่เช็ค response — กลับมาใช้ fbSendReply()
              // ธรรมดาแทนไปก่อน
              await fbSendReply(psid, finalReply)
            }
            await saveHistoryExtended(userId, [...history, { role: 'user', text: userMessage }, { role: 'model', text: finalReply }])
            log.info('fb.reply.sent', { userId, latencyMs: Date.now() - startTime, replyLength: finalReply.length })
            try { await redis.zincrby('question_freq', 1, userMessage.slice(0, 100)) } catch { /* Redis ล่ม */ }
            })
          }

          // --- IMAGE (รวมกรณีรูป + caption ในข้อความเดียว) ---
          if (event.message?.attachments?.some(a => a.type === 'image')) {
            // บันทึกฝั่งลูกค้าไว้ก่อน isScheduledOff() check เสมอ (ไม่ว่าบอทเปิดหรือปิด) ให้แอดมิน
            // เห็นในหน้าประวัติแชทว่าลูกค้าส่งรูปมา — คำตอบบอทไม่ต้อง log ซ้ำตรงนี้ เพราะ fbSend()/
            // fbSendReply() ที่ทุกจุดตอบใน branch นี้ใช้อยู่แล้ว log ฝั่งบอทให้อัตโนมัติหลังส่งสำเร็จ
            // (เรื่องที่ 40, 2026-08-08)
            logChat({ userId, channel: 'Facebook', role: 'user', message: '[ลูกค้าส่งรูปภาพ]', ts: Date.now() })

            // ตรวจ schedule — ถ้าอยู่ในช่วงปิดบอท ไม่ตอบ (แอดมินดูแลเอง)
            // (เดิม branch นี้ลืมเช็ค ทำให้บอทตอบรูปภาพได้แม้ตั้งเวลาปิดไว้ — การเช็คนี้คงไว้ ไม่ยกเลิก)
            // (ยกเลิกเรื่องที่ 39, 2026-08-10 — เดิมเคยเก็บไว้ใน history ระหว่างปิดบอทเพื่อดึงมาต่อตอนเปิด
            // เจอปัญหาจริงเหมือน TEXT branch: แอดมินคุยจบเรื่องกับลูกค้าเองนอกระบบไปแล้วระหว่างปิดบอท
            // บอทเปิดมาแล้วดึง history เก่ามาต่อซ้ำ — กลับไปเงียบเฉยๆ ไม่บันทึกอะไรเหมือนก่อนเรื่องที่ 39)
            if (await isScheduledOff('fb')) {
              log.info('fb.image.scheduled_off', { userId })
              return
            }

            const history = await getHistory(userId)
            // .filter() แทน .find() — เดิมดึงมาแค่รูปแรกรูปเดียว ถ้าลูกค้าส่งอัลบั้มหลายรูป
            // พร้อมกันในข้อความเดียว รูปที่ 2 เป็นต้นไปหายไปตั้งแต่ต้นทางเลย (2026-08-05)
            const imageUrls = (event.message?.attachments ?? [])
              .filter(a => a.type === 'image')
              .map(a => a.payload?.url)
              .filter((u): u is string => !!u)
            const caption = event.message?.text

            if (holidayNotice) await fbSend(psid, holidayNotice)
            if (greetFirst) await fbSend(psid, getWelcomeMessage())

            // (เรื่องที่ 85) เป็นสติกเกอร์ (ไม่ใช่รูปจริง) — ทักทายไปแล้วถ้าเป็นข้อความแรกของวัน (บรรทัด
            // ด้านบน) แต่ไม่วิเคราะห์/ถามยืนยันต่อ ปล่อยเงียบเฉพาะระหว่างบทสนทนา — ดูเหตุผลเต็มที่
            // isStickerAttachment()
            const isSticker = isStickerAttachment(event.message?.attachments)
            log.info('fb.image.sticker_check', { userId, isSticker })
            if (isSticker) {
              log.info('fb.image.sticker_ignored', { userId })
              return
            }

            if (imageUrls.length === 0) {
              await fbSend(psid, 'รบกวนลูกค้าพิมพ์ชื่อรุ่นที่สนใจได้ไหมคะ น้องใจดีจะได้ช่วยหาข้อมูลให้ถูกต้องค่ะ')
              log.info('fb.image.no_url', { userId })
              return
            }

            // ดาวน์โหลดรูปทั้งหมด (Facebook ส่ง URL มาตรงๆ)
            const base64Images: string[] = []
            try {
              for (const url of imageUrls) {
                const imgRes = await fetch(url, { signal: AbortSignal.timeout(8000) })
                base64Images.push(Buffer.from(await imgRes.arrayBuffer()).toString('base64'))
              }
            } catch (err) {
              log.error('fb.image.download_failed', { userId, err: (err as Error).message })
              await fbSend(psid, 'รบกวนลูกค้าพิมพ์ชื่อรุ่นที่สนใจได้ไหมคะ น้องใจดีจะได้ช่วยหาข้อมูลให้ถูกต้องค่ะ')
              return
            }

            // กรณีส่งรูป + caption พร้อมกัน → อ่านรูป+ข้อความพร้อมกัน สรุป+ถามยืนยันก่อนเสมอ
            // แทนตอบทันที (เดิมค้นเว็บอัตโนมัติทุกครั้งผ่าน generateReplyWithImage() แม้คำถามไม่
            // เกี่ยวกับสเปกสินค้าเลยก็ตาม) เมื่อลูกค้ายืนยันแล้วข้อความตอบกลับจะเดินเข้า flow ข้อความ
            // ปกติเอง (ค้นชีตก่อน) (2026-08-01) — timeout dynamic ตามจำนวนรูป (2026-08-05, ปรับเพิ่ม
            // 2026-08-10 ให้ตรงกับ LINE — เจอเคสจริง 2 รูปถ่ายจริง+ข้อความยาว+FAQ เต็ม timeout เดิม
            // ไม่พอ ต้องตกไปตอบ UNAVAILABLE_MSG — capped ที่ 45s กันเกินงบ maxDuration=60s)
            if (caption) {
              // ขยับฐานจาก 25s เป็น 35s ให้ตรงกับ LINE (2026-08-18, เรื่องที่ 54 เดิมแก้แค่
              // line-webhook/route.ts ไม่ได้ sync มาที่นี่ด้วย ทั้งที่โค้ดเหมือนกันเป๊ะ — แก้ตาม
              // ตอนนี้ 2026-08-19, เรื่องที่ 56)
              let imageTextFailureReason: string | null = null
              const dynamicTimeout = Math.min(35000 + 10000 * (base64Images.length - 1), 45000)
              const faqTextForImage = await fetchFAQ()
              const withTextResult = await Promise.race([
                analyzeImageWithText(base64Images, caption, faqTextForImage),
                new Promise<{ kind: 'unclear' }>((_, reject) => setTimeout(() => reject(new Error('timeout')), dynamicTimeout)),
              ]).catch((err) => {
                imageTextFailureReason = (err as Error).message
                log.error('fb.image_text_failed', { err: imageTextFailureReason, userId, imageCount: base64Images.length })
                return { kind: 'unclear' as const }
              })

              if (withTextResult.kind === 'unclear') {
                await fbSend(psid, UNAVAILABLE_MSG)
                const latencyMs = Date.now() - startTime
                log.info('fb.image_text.unclear', { userId, latencyMs, imageCount: base64Images.length })
                // บันทึกถาวรลง Redis แทนพึ่ง Vercel live log อย่างเดียว — sync กับ line-webhook/route.ts
                // (2026-08-19, เรื่องที่ 56) ใช้ key ร่วมกันข้ามช่องทาง แยกด้วย field channel
                try {
                  await redis.lpush('image_text_failure_log', JSON.stringify({
                    ts: new Date().toISOString(), userId, latencyMs, imageCount: base64Images.length,
                    channel: 'facebook', reason: imageTextFailureReason ?? 'model_unclear',
                  }))
                  await redis.ltrim('image_text_failure_log', 0, 499)
                } catch { /* Redis ล่ม — ข้าม */ }
                return
              }

              // ประเภท E (ข้อความ/แบบฟอร์ม/บทสนทนาบุคคลที่สาม) — handoff ทันที ไม่ผ่านขั้นยืนยัน
              // ไม่บันทึก history เป็น pending-confirm เพราะไม่ไหลเข้า protocol ไหนต่อ (2026-08-06)
              if (withTextResult.kind === 'handoff') {
                await fbSend(psid, IMAGE_HANDOFF_MSG)
                notifyAdminFacebook(psid, '⚠️ ลูกค้าส่งรูปภาพที่มีข้อมูลบุคคลที่สาม (แบบฟอร์ม/บทสนทนา) รบกวนตรวจสอบและติดต่อลูกค้าเองด้วยค่ะ').catch(() => {})
                log.info('fb.image_text.handoff', { userId, latencyMs: Date.now() - startTime, imageCount: base64Images.length })
                return
              }

              // ประเภท G (ใบเสร็จ/สลิปขนส่ง/หลักฐานโอนเงิน) หรือ F+ถามสต็อก — รับทราบ/ตอบทันที
              // แล้ว handoff เลย ไม่ผ่านขั้นยืนยัน ไม่บันทึก pending-confirm history (2026-08-06, เรื่องที่ 34)
              if (withTextResult.kind === 'ackHandoff') {
                await fbSend(psid, withTextResult.message)
                notifyAdminFacebook(psid, `⚠️ ลูกค้าส่งรูปภาพ/ข้อความที่ต้องรอแอดมินยืนยัน: ${withTextResult.message}`).catch(() => {})
                log.info('fb.image_text.ack_handoff', { userId, latencyMs: Date.now() - startTime, imageCount: base64Images.length })
                return
              }

              await fbSend(psid, withTextResult.confirmMessage)
              await saveHistoryExtended(userId, [...history, { role: 'user', text: `[รูปภาพ+ข้อความ] ${withTextResult.summary}` }, { role: 'model', text: withTextResult.confirmMessage }])
              log.info('fb.image_text.confirm_sent', { userId, latencyMs: Date.now() - startTime, imageCount: base64Images.length })
              return
            }

            // วิเคราะห์รูป — ระบุยี่ห้อ/รุ่น หรือจำแนกเจตนาอื่น (2026-08-01)
            let intent: Awaited<ReturnType<typeof analyzeImageIntent>> = { kind: 'unclear' }
            try {
              intent = await analyzeImageIntent(base64Images)
              log.info('fb.image.intent_analyzed', { userId, kind: intent.kind, imageCount: base64Images.length })
            } catch { /* วิเคราะห์ล้มเหลว */ }

            // 5.2: อ่านไม่ออก → ถามชื่อรุ่น (พฤติกรรมเดิม)
            if (intent.kind === 'unclear') {
              await fbSend(psid, 'รบกวนลูกค้าพิมพ์ชื่อรุ่นที่สนใจได้ไหมคะ น้องใจดีจะได้ช่วยหาข้อมูลให้ถูกต้องค่ะ')
              log.info('fb.image.ocr_not_found', { userId })
              return
            }

            // สติกเกอร์/การ์ตูน/อีโมจิแสดงอารมณ์ (ไม่ใช่สติกเกอร์ทางการของ Facebook ที่ isStickerAttachment()
            // ดักไว้แล้ว — เคสนี้คือสติกเกอร์ชุดอื่นที่มาเป็น attachment type:"image" ธรรมดาไม่มี sticker_id)
            // เงียบเหมือนเส้นทางสติกเกอร์ทางการ ไม่ถามยืนยันเรื่องที่ไม่เกี่ยวข้อง
            if (intent.kind === 'sticker') {
              log.info('fb.image.sticker_classified_ignored', { userId })
              return
            }

            // ประเภท E (ข้อความ/แบบฟอร์ม/บทสนทนาบุคคลที่สาม) — handoff ทันที ไม่ผ่านขั้นยืนยัน (2026-08-06)
            if (intent.kind === 'handoff') {
              await fbSend(psid, IMAGE_HANDOFF_MSG)
              notifyAdminFacebook(psid, '⚠️ ลูกค้าส่งรูปภาพที่มีข้อมูลบุคคลที่สาม (แบบฟอร์ม/บทสนทนา) รบกวนตรวจสอบและติดต่อลูกค้าเองด้วยค่ะ').catch(() => {})
              log.info('fb.image.intent_handoff', { userId })
              return
            }

            // ประเภท G (ใบเสร็จ/สลิปขนส่ง/หลักฐานโอนเงิน) — รับทราบทันที+handoff ไม่ผ่านขั้นยืนยัน (2026-08-06, เรื่องที่ 34)
            if (intent.kind === 'ackHandoff') {
              await fbSend(psid, intent.message)
              notifyAdminFacebook(psid, `⚠️ ลูกค้าส่งรูปภาพที่ต้องรอแอดมินยืนยัน: ${intent.message}`).catch(() => {})
              log.info('fb.image.intent_ack_handoff', { userId })
              return
            }

            // 5.2b: รูปประเภทอื่น (error/IMEI/สกรีนช็อต/เอกสาร) → สรุป+ถามยืนยัน แล้วรอข้อความตอบกลับ
            if (intent.kind === 'other') {
              await saveHistoryExtended(userId, [...history, { role: 'user', text: `[ลูกค้าส่งรูปภาพ: ${intent.summary}]` }, { role: 'model', text: intent.confirmMessage }])
              await fbSend(psid, intent.confirmMessage)
              log.info('fb.image.intent_confirm_sent', { userId, latencyMs: Date.now() - startTime })
              return
            }

            // 5.3: เจอรุ่นสินค้า → บันทึก URL + quick reply ผูก model (พฤติกรรมเดิม)
            // เก็บเป็น list แทน key เดี่ยว (fb_img_list: แทน fb_img_url:) — เผื่อรองรับหลายรูปในอนาคต
            // (2026-08-05) ปุ่ม "สเปค/ฟังก์ชัน" ไม่โหลด/OCR รูปซ้ำแล้ว อ่านชื่อรุ่นจาก fb_img_product:
            // แทน (เรื่องที่ 87)
            const ocrProduct = intent.product
            await saveHistoryExtended(userId, [...history, { role: 'user', text: `[ลูกค้าส่งรูปภาพสินค้า: ${ocrProduct}]` }, { role: 'model', text: '[แสดงเมนูตัวเลือก]' }])
            try {
              await redis.del(`fb_img_list:${userId}`)
              await redis.rpush(`fb_img_list:${userId}`, ...imageUrls)
              await redis.expire(`fb_img_list:${userId}`, FB_IMG_TTL)
              // (เรื่องที่ 87) เก็บชื่อรุ่นไว้ด้วย ให้ปุ่ม "สเปค/ฟังก์ชัน" ใช้ต่อได้โดยไม่ต้องโหลด/OCR รูปซ้ำ
              await redis.set(`fb_img_product:${userId}`, ocrProduct, { ex: FB_IMG_TTL })
            } catch { /* Redis ล่ม */ }

            const priceBtn = (`ราคา ${ocrProduct}`).slice(0, 20)
            await fbSendQuickReplies(
              psid,
              'ต้องการให้น้องใจดีช่วยเรื่องอะไรคะ',
              [
                { title: priceBtn, payload: 'IMG_PRICE' },
                { title: 'สเปค/ฟังก์ชัน', payload: 'QUERY_SPEC' },
                { title: 'วิธีสั่งซื้อ', payload: 'QUERY_ORDER' },
              ]
            )
            log.info('fb.image.intent_sent', { userId, product: ocrProduct, latencyMs: Date.now() - startTime })
          }

          // --- POSTBACK (quick reply tapped) ---
          if (event.postback) {
            const { payload, title } = event.postback
            const history = await getHistory(userId)
            const handoffMsg = getHandoffMessage()
            const faqText = await fetchFAQ()

            let queryText = title
            if (payload === 'QUERY_SPENDERNETWORK') queryText = 'สอบถาม Spendernetwork'
            else if (payload === 'QUERY_RADIO') queryText = 'สอบถามการใช้งานและราคาวิทยุสื่อสาร'
            else if (payload === 'REPORT_ISSUE') queryText = 'แจ้งปัญหาการใช้งาน'
            else if (payload === 'QUERY_SPEC') queryText = 'สอบถามสเปกและฟังก์ชันการใช้งาน'
            else if (payload === 'CONTACT_SERVICE') queryText = 'ติดต่อศูนย์บริการ'

            if (shouldHandoff(queryText)) {
              await fbSend(psid, handoffMsg)
              return
            }

            // ชั้น 1: กันถามซ้ำเป๊ะ — เทียบ "คำถาม/ปุ่มที่กด" ไม่ใช่ "คำตอบบอท" (เหมือน text flow ด้านบน)
            try {
              const lastQuestion = await redis.get<string>(`last_question:${userId}`)
              if (lastQuestion && lastQuestion === queryText) {
                const [repeatCount] = await redis.pipeline()
                  .incr(`repeat_count:${userId}`)
                  .expire(`repeat_count:${userId}`, LAST_ANSWER_TTL)
                  .exec() as [number, number]
                if (repeatCount === 1) {
                  const reminder = 'ข้อมูลเดิมตามที่แจ้งไปนะคะ ไม่ทราบว่ามีอะไรให้น้องใจดีช่วยเพิ่มเติมไหมคะ 😊'
                  await fbSend(psid, reminder)
                  await saveHistoryExtended(userId, [...history, { role: 'user', text: queryText }, { role: 'model', text: reminder }])
                  log.info('fb.postback.duplicate_reminded', { userId })
                } else {
                  log.info('fb.postback.duplicate_suppressed', { userId, repeatCount })
                }
                return
              }
            } catch { /* Redis ล่ม — ดำเนินการต่อปกติ */ }

            const geminiController2 = new AbortController()
            const geminiTimeoutId2 = setTimeout(() => geminiController2.abort(), 7000)
            const reply = await generateReply(queryText, faqText, history, handoffMsg, 'facebook', geminiController2.signal)
              .catch(() => GEMINI_UNAVAILABLE)
            clearTimeout(geminiTimeoutId2)

            // (เรื่องที่ 67) reply === OUT_OF_DOMAIN เปลี่ยนเป็น .includes() เพราะ OUT_OF_DOMAIN ไม่มี
            // วงเล็บแล้ว (ตัดออกด้านบน) — ถ้ายังใช้ strict equality เดิม จะพลาดกรณี Gemini ใส่วงเล็บ
            // ถูกต้อง ("[OUT_OF_DOMAIN]" ไม่เท่ากับ "OUT_OF_DOMAIN" เป๊ะ) กลายเป็นสร้างบั๊กใหม่แทน
            const finalReply = (reply === NOT_FOUND || reply.includes(OUT_OF_DOMAIN) || reply === GEMINI_UNAVAILABLE)
              ? UNAVAILABLE_MSG : reply

            // จำคำถามล่าสุดไว้เทียบซ้ำรอบหน้า
            try {
              await redis.set(`last_question:${userId}`, queryText, { ex: LAST_ANSWER_TTL })
              await redis.del(`repeat_count:${userId}`)
            } catch { /* Redis ล่ม — ส่งปกติ */ }

            await fbSendReply(psid, finalReply)
            await saveHistoryExtended(userId, [...history, { role: 'user', text: queryText }, { role: 'model', text: finalReply }])
            log.info('fb.postback.replied', { userId, payload, latencyMs: Date.now() - startTime })
          }

        } catch (err) {
          log.error('fb.webhook.error', { err: (err as Error).message, userId })
          logWebhookError({ userId, channel: 'facebook', type: 'webhook_error', detail: (err as Error).message }).catch(() => {})
          try { await fbSend(psid, DEFAULT_REPLY) } catch { /* swallow */ }
        }
      })
    )
  )

  return NextResponse.json({ ok: true })
}
