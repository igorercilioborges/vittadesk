import { z } from 'zod';
import { ClinicError, clinicPost } from './clinic-http.js';
import { db, required, result } from './config.js';
import { safePhoto, socketPhone } from './directory.js';
import { connectedSocket } from './whatsapp.js';

const staff = ['admin','manager','receptionist'];
const scope = z.object({clinicId:z.uuid()});

clinicPost('/whatsapp/open', scope.extend({contactId:z.uuid()}), staff, async ({clinicId,contactId},res) => {
  const session = result(await db.from('whatsapp_sessions').select('phone_number,enabled').eq('clinic_id',clinicId).maybeSingle());
  if (!session?.enabled || !session.phone_number) throw new ClinicError('Conecte o WhatsApp desta clínica.');
  const contact = result(await db.from('whatsapp_contacts').select('jid,phone,saved_name')
    .eq('clinic_id',clinicId).eq('account_phone',session.phone_number).eq('id',contactId).maybeSingle());
  if (!contact?.saved_name) throw new ClinicError('Contato fora da agenda do WhatsApp vinculado.',404);
  const chats = db.from('conversations').select('*').eq('clinic_id',clinicId).order('updated_at',{ascending:false}).limit(1);
  const existing = result(await (contact.phone ? chats.eq('phone',contact.phone) : chats.eq('remote_jid',contact.jid)).maybeSingle());
  if (existing) { res.json(existing); return; }
  const patient = contact.phone ? result(await db.from('patients').select('id').eq('clinic_id',clinicId)
    .eq('phone',contact.phone).maybeSingle()) : null;
  const chat = required(await db.from('conversations').upsert({
    clinic_id:clinicId, remote_jid:contact.jid, phone:contact.phone, ...(patient ? {patient_id:patient.id}:{}),
  }, {onConflict:'clinic_id,remote_jid'}).select('*').single());
  res.json(chat);
});

clinicPost('/whatsapp/photos', scope.extend({contacts:z.array(z.uuid()).max(32)}), staff, async ({clinicId,contacts},res) => {
  const socket = connectedSocket(clinicId);
  const account = socket && socketPhone(socket);
  if (!socket || !account || !contacts.length) { res.json([]); return; }
  const rows = required(await db.from('whatsapp_contacts').select('id,jid,photo_checked_at,photo_url')
    .eq('clinic_id',clinicId).eq('account_phone',account).in('id',contacts));
  const cutoff = Date.now() - 6 * 3600_000;
  const photos = [];
  for (let i=0;i<rows.length;i+=6) {
    photos.push(...await Promise.all(rows.slice(i,i+6).map(async row => {
      if (row.photo_checked_at && Date.parse(row.photo_checked_at)>cutoff)
        return {id:row.id,photo_url:row.photo_url};
      let photo = null;
      try { photo = safePhoto(await socket.profilePictureUrl(row.jid,'preview',2500)); } catch { /* fallback to initials */ }
      if (connectedSocket(clinicId)!==socket) return {id:row.id,photo_url:null};
      result(await db.from('whatsapp_contacts').update({photo_url:photo,photo_checked_at:new Date().toISOString()})
        .eq('clinic_id',clinicId).eq('account_phone',account).eq('id',row.id));
      return {id:row.id,photo_url:photo};
    })));
  }
  res.json(photos);
});
