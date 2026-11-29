import { jidDecode, jidNormalizedUser, type Contact, type WASocket } from '@whiskeysockets/baileys';
import { db, result } from './config.js';

const individualJid = /^\d+@(s\.whatsapp\.net|lid)$/;
const number = /^\d{6,15}$/;
export function socketPhone(socket: WASocket) {
  const phone = jidDecode(socket.user?.id)?.user;
  return phone && number.test(phone) ? phone : undefined;
}

export async function saveDirectory(clinic: string, account: string, contacts: Partial<Contact>[]) {
  const entries = new Map<string, { jid:string; phone?:string; saved_name?:string; display_name?:string }>();
  for (const contact of contacts) {
    const jid = jidNormalizedUser(contact.phoneNumber || contact.id);
    if (!individualJid.test(jid)) continue;
    const phone = jid.endsWith('@s.whatsapp.net') ? jidDecode(jid)?.user : undefined;
    if (phone === account) continue;
    const prior = entries.get(jid);
    entries.set(jid, { jid, phone: phone && number.test(phone) ? phone : undefined,
      saved_name: contact.name?.trim().slice(0,150) || prior?.saved_name,
      display_name: (contact.notify || contact.verifiedName)?.trim().slice(0,150) || prior?.display_name,
    });
  }
  const rows = [...entries.values()];
  for (let i = 0; i < rows.length; i += 200) {
    result(await db.rpc('sync_whatsapp_contacts', { p_clinic:clinic, p_phone:account, p_contacts:rows.slice(i,i+200) }));
  }
}

export function safePhoto(value?: string) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /(^|\.)whatsapp\.net$/.test(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}
