'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { TZDate } from '@date-fns/tz';
import { format, isSameDay } from 'date-fns';
import {
  Bot,
  CalendarCheck,
  Headphones,
  Mail,
  MessageCircle,
  MessageSquarePlus,
  Search,
  Pause,
  Play,
  ScanLine,
  Send,
  Sparkles,
} from 'lucide-react';
import QRCode from 'qrcode';
import { Button } from '@/components/ui/button';
import { type Clinic, type Data, type Chat, nameInitials, statusLabels } from '@/lib/model';
import { supabase } from '@/lib/supabase';
import { clinicRequest } from '@/lib/clinic-worker';
import type { Write } from './workspace';
import { field, Heading, Modal } from './forms';

type DirectoryContact = {id:string;jid:string;phone:string|null;saved_name:string|null;display_name:string|null;photo_url:string|null;photo_checked_at:string|null};
const normalizedSearch=(value:string)=>value.normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('pt-BR').trim();
function ContactPhoto({name,url}:{name:string;url?:string|null}) {
  const [failed,setFailed]=useState('');
  return <span className="avatar chat-avatar">
    {url && url!==failed ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={url} alt="" referrerPolicy="no-referrer" loading="lazy" onError={()=>setFailed(url)}/>
    ):nameInitials(name)}
  </span>;
}

export function ChatDesk({
  clinicId,
  data,
  write,
  canWrite,
  timezone,
}: {
  clinicId: string;
  data: Data;
  write: Write;
  canWrite: boolean;
  timezone: string;
}) {
  const [selected, setSelected] = useState('');
  const [showContacts,setShowContacts] = useState(false);
  const [directory,setDirectory] = useState<{account:string; contacts:DirectoryContact[]}>({account:'',contacts:[]});
  const [syncing,setSyncing] = useState(false);
  const [contactSearch,setContactSearch] = useState('');
  const [chatSearch,setChatSearch] = useState('');
  const [contactLimit,setContactLimit] = useState(24);
  const [activeContact,setActiveContact] = useState('');
  const [openedChat,setOpenedChat] = useState<Chat|null>(null);
  const pendingPhotos=useRef(new Set<string>());
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const whatsappEnabled = data.whatsapp_sessions.some((session) => session.enabled);
  useEffect(() => {
    if (!supabase || !workerUrl || !whatsappEnabled) return;
    const controller = new AbortController();
    const wake = () => {
      if (document.visibilityState === 'visible')
        void wakeWhatsAppWorker(controller.signal).catch(() => {});
    };
    wake();
    const timer = setInterval(wake, 5 * 60_000);
    document.addEventListener('visibilitychange', wake);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [whatsappEnabled]);
  const session=data.whatsapp_sessions[0];
  const account=session?.phone_number;
  const contacts=directory.account===account ? directory.contacts : [];
  useEffect(()=>{
    const client=supabase;
    if (!client || !account || !canWrite) return;
    let active=true;
    async function loadContacts() {
      const results:DirectoryContact[]=[];
      setSyncing(true);
      try {
        for (let offset=0;;offset+=500) {
          const {data,error}=await client!.from('whatsapp_contacts')
            .select('id,jid,phone,saved_name,display_name,photo_url,photo_checked_at')
            .eq('clinic_id',clinicId).eq('account_phone',account).order('id').range(offset,offset+499);
          if (!active) return;
          if (error) throw new Error(error.message);
          results.push(...data);
          if (data.length<500) break;
        }
        setDirectory({account:account!,contacts:results});
      } catch (issue) {
        if(active)setError((issue as Error).message);
      } finally { if(active)setSyncing(false); }
    }
    void loadContacts();
    return ()=>{active=false;};
  },[clinicId,account,canWrite,showContacts]);
  const contactsByJid=new Map(contacts.map(contact=>[contact.jid,contact]));
  const contactsByPhone=new Map(contacts.filter(contact=>contact.phone).map(contact=>[contact.phone,contact]));
  const contactFor=(row:Chat)=>contactsByJid.get(row.remote_jid) ?? contactsByPhone.get(row.phone);
  const patientsById=new Map(data.patients.map(patient=>[patient.id,patient]));
  const chatName=(row:Chat)=>contactFor(row)?.saved_name ||
    (row.patient_id ? patientsById.get(row.patient_id)?.full_name : '') || contactFor(row)?.display_name ||
    row.phone || 'Contato do WhatsApp';
  const chats = [...data.conversations];
  if (openedChat && !chats.some(item=>item.id===openedChat.id)) chats.push(openedChat);
  chats.sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
  const chat = chats.find(row=>row.id===selected) ?? chats[0];
  const chatsVisible = chats.filter(row=>normalizedSearch(chatName(row)+' '+(row.phone??'')).includes(normalizedSearch(chatSearch)));
  const saved = showContacts ? contacts.filter(contact=>contact.saved_name &&
    normalizedSearch(contact.saved_name+' '+(contact.phone??'')).includes(normalizedSearch(contactSearch)))
    .sort((a,b)=>a.saved_name!.localeCompare(b.saved_name!,'pt-BR')) : [];
  const suggested = saved.slice(0,contactLimit);
  const requestedPhotos = [...new Set([
    ...(chat?[contactFor(chat)?.id]:[]),
    ...suggested.slice(0,20).map(item=>item.id),
    ...chatsVisible.slice(0,16).map(item=>contactFor(item)?.id),
  ].filter((id):id is string=>Boolean(id)))].slice(0,32).join(',');
  useEffect(()=>{
    if (!canWrite || session?.status!=='connected' || !requestedPhotos) return;
    const cache=pendingPhotos.current;
    const ids=requestedPhotos.split(',').filter(id=>!cache.has(id));
    if (!ids.length) return;
    ids.forEach(id=>cache.add(id));
    void clinicRequest<{id:string;photo_url:string|null}[]>('/whatsapp/photos',{clinicId,contacts:ids})
      .then(result=>{
        const urls=new Map(result.map(row=>[row.id,row.photo_url]));
        setDirectory(current=>current.account!==account ? current : {...current,contacts:current.contacts.map(item=>
          urls.has(item.id)?{...item,photo_url:urls.get(item.id)??null}:item)});
        ids.filter(id=>!urls.has(id)).forEach(id=>cache.delete(id));
      }).catch(()=>ids.forEach(id=>cache.delete(id)));
  },[requestedPhotos,clinicId,canWrite,account,session?.status]);
  const patient = data.patients.find((row) => row.id === chat?.patient_id);
  const title = chat ? chatName(chat) : 'Contato do WhatsApp';
  const latestByChat = new Map<string,Data['messages'][number]>();
  for (const entry of data.messages) {
    const current=latestByChat.get(entry.conversation_id);
    if (!current || current.created_at<entry.created_at) latestByChat.set(entry.conversation_id,entry);
  }
  async function openContact(contact:DirectoryContact) {
    setError('');setActiveContact(contact.id);
    try {
      const result=await clinicRequest<Chat>('/whatsapp/open',{clinicId,contactId:contact.id});
      setOpenedChat(result);setSelected(result.id);setMessage('');setShowContacts(false);
    } catch (issue) {setError((issue as Error).message);}
    finally {setActiveContact('');}
  }
  const messages = data.messages
    .filter((row) => row.conversation_id === chat?.id)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const lastMessageId = messages.at(-1)?.id;
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' });
  }, [lastMessageId]);
  const history = data.appointments
    .filter((row) => row.patient_id === patient?.id)
    .sort((a, b) => b.start_time.localeCompare(a.start_time));
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!chat || !message.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await write('messages', 'insert', { conversation_id: chat.id, sender: 'human', body: message.trim() });
      setMessage('');
    } catch (issue) {
      setError((issue as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Heading
        title="Atendimento"
        description="Acompanhe conversas e assuma o atendimento quando precisar."
      />
      <section className="card chat-grid">
        <aside className="chat-list">
          <div className="chat-list-heading">
            <h2>Conversas</h2>
            {canWrite && supabase && <Button size="icon" aria-label="Nova conversa" title="Nova conversa"
              onClick={()=>{setContactSearch('');setContactLimit(24);setError('');setShowContacts(true);}}><MessageSquarePlus size={18}/></Button>}
          </div>
          <label className="chat-search"><Search size={16}/><input aria-label="Buscar conversas" placeholder="Buscar conversas" value={chatSearch}
            onChange={event=>setChatSearch(event.target.value)}/></label>
          {chatsVisible.length ? chatsVisible.map(row=>{
            const name=chatName(row);
            const last=latestByChat.get(row.id);
            return <button className={chat?.id===row.id?'selected':''} key={row.id}
              onClick={()=>{setSelected(row.id);setMessage('');setError('');}}>
              <ContactPhoto name={name} url={contactFor(row)?.photo_url}/>
              <span className="chat-list-copy"><strong>{name}</strong><small>{last?.body || 'Conversa iniciada'}</small></span>
              {last&&<time>{format(new TZDate(last.created_at,timezone),'HH:mm')}</time>}
            </button>;
          }) : <p className="empty">{chats.length?'Nenhuma conversa encontrada.':'Nenhuma conversa.'}</p>}
        </aside>
        <div className="chat-main">
          {chat ? (
            <>
              <header>
                <div className="chat-header-contact">
                  <ContactPhoto name={title} url={contactFor(chat)?.photo_url}/>
                  <div><strong>{title}</strong><small>{chat.is_bot_paused?'Atendimento humano':'Maria disponível'}</small></div>
                </div>
                {canWrite && (
                  <Button
                    onClick={async () => {
                      try {
                        setError('');
                        await write(
                          'conversations',
                          'update',
                          { is_bot_paused: !chat.is_bot_paused },
                          chat.id,
                        );
                      } catch (issue) {
                        setError((issue as Error).message);
                      }
                    }}
                  >
                    {chat.is_bot_paused ? <Play size={15} /> : <Pause size={15} />}{' '}
                    {chat.is_bot_paused ? 'Retomar Maria' : 'Pausar Maria'}
                  </Button>
                )}
              </header>
              <div className="messages">
                {messages.map((row) => (
                  <div key={row.id} className={`bubble ${row.sender}`}>
                    <small>
                      {row.external_id?.startsWith('reminder:') ? 'Confirmação' :
                        row.sender === 'patient' ? title : row.sender === 'maria' ? 'Maria' : 'Equipe'}
                    </small>
                    <p>{row.body}</p>
                    <small>
                      {format(new TZDate(row.created_at, timezone), 'HH:mm')}
                      {row.delivery === 'failed'
                        ? ' · Falha no envio'
                        : row.delivery === 'queued'
                          ? ' · Na fila'
                          : ''}
                    </small>
                  </div>
                ))}
                <div ref={bottom} />
              </div>
              {error && (
                <p className="notice" role="alert">
                  {error}
                </p>
              )}
              {canWrite && (
                <form className="composer" onSubmit={send}>
                  <input
                    aria-label="Mensagem"
                    placeholder="Escreva uma mensagem..."
                    value={message}
                    maxLength={12000}
                    onChange={(event) => setMessage(event.target.value)}
                  />
                  <Button
                    variant="default"
                    aria-label="Enviar mensagem"
                    type="submit"
                    disabled={!message.trim() || busy}
                  >
                    <Send size={17} />
                  </Button>
                </form>
              )}
            </>
          ) : (
            <p className="empty">
              <MessageCircle size={20} /> Selecione uma conversa.
            </p>
          )}
        </div>
        <aside className="chat-record">
          <h2>Ficha do paciente</h2>
          {patient ? (
            <>
              <strong>{patient.full_name}</strong>
              <p>+{patient.phone}</p>
              <p>{patient.insurance_type === 'convenio' ? 'Convênio' : 'Particular'}</p>
            </>
          ) : (
            <p className="muted">Nenhum paciente vinculado.</p>
          )}
          <h3>Agendamentos</h3>
          {history.slice(0, 5).map((row) => (
            <p key={row.id}>
              {format(new TZDate(row.start_time, timezone), 'dd/MM HH:mm')} · {statusLabels[row.status]}
            </p>
          ))}
        </aside>
      </section>
      {showContacts && <Modal title="Nova conversa" close={()=>setShowContacts(false)}>
        <label className="chat-search"><Search size={17}/><input value={contactSearch} aria-label="Buscar contatos do WhatsApp" placeholder="Nome ou telefone"
          onChange={event=>{setContactSearch(event.target.value);setContactLimit(24);}}/></label>
        {error && <p className="notice" role="alert">{error}</p>}
        {suggested.length ? <div className="directory-list">
          {suggested.map(contact=><button type="button" key={contact.id} disabled={Boolean(activeContact)} onClick={()=>void openContact(contact)}>
            <ContactPhoto name={contact.saved_name!} url={contact.photo_url}/>
            <span><strong>{contact.saved_name}</strong><small>{activeContact===contact.id?'Abrindo…':contact.phone ? '+'+contact.phone : 'WhatsApp'}</small></span>
          </button>)}
          {saved.length>suggested.length&&<Button onClick={()=>setContactLimit(limit=>limit+24)}>Mostrar mais</Button>}
        </div> : <p className="empty">{syncing?'Carregando contatos…':account
          ? (contactSearch?'Nenhum contato encontrado.':'A sessão ainda não disponibilizou contatos salvos.')
          : 'Vincule a conta em Ferramentas & Conexões.'}</p>}
      </Modal>}
    </>
  );
}

export function Agents({
  data,
  clinic,
  write,
  canManage,
}: {
  data: Data;
  clinic: Clinic;
  write: Write;
  canManage: boolean;
}) {
  const [rules, setRules] = useState<'settings' | 'activate' | null>(null);
  const [updating, setUpdating] = useState(false);
  const [agentError, setAgentError] = useState('');
  const whatsapp = data.whatsapp_sessions[0];
  const connected = whatsapp?.enabled && whatsapp.status === 'connected';
  const mariaActive = clinic.settings.maria_enabled === true;
  const pilot = clinic.settings.maria_enabled === undefined && whatsapp?.maria_enabled;
  const remindersActive = clinic.settings.appointment_reminders_enabled === true;
  const activating = rules === 'activate';
  const tz = clinic.settings.timezone || 'America/Sao_Paulo';
  const now = new TZDate(Date.now(), tz);
  const events = data.agent_events.slice().sort((a, b) => b.created_at.localeCompare(a.created_at));
  const today = events.filter((row) => isSameDay(now, new TZDate(row.created_at, tz)));
  const latest = events.find((row) => ['processing', 'scheduling', 'idle'].includes(row.action_type));
  const state = !mariaActive && !pilot
    ? 'Desativada'
    : !connected
    ? 'WhatsApp desconectado'
    : pilot ? 'Em teste'
    : !latest || Date.now() - Date.parse(latest.created_at) > 120000
      ? 'Online'
      : latest.action_type === 'processing'
        ? 'Atendendo'
        : latest.action_type === 'scheduling'
          ? 'Agendando'
          : 'Online';
  const sentReminders = data.messages.filter(row => row.external_id?.startsWith('reminder:') &&
    row.delivery === 'sent' && isSameDay(now, new TZDate(row.created_at, tz))).length;

  async function changeAgents(settings: Partial<Clinic['settings']>) {
    setAgentError('');
    setUpdating(true);
    try {
      await write('clinics', 'update', { settings });
    } catch (issue) {
      setAgentError((issue as Error).message);
    } finally {
      setUpdating(false);
    }
  }
  return (
    <>
      <Heading title="Escritório virtual" description="Acompanhe a atividade dos agentes da clínica.">
        {canManage && <Button onClick={() => setRules('settings')} disabled={updating}>Configurar Maria</Button>}
      </Heading>
      <section className="office" aria-label="Estações do escritório virtual">
        <article className="station card">
          <span className="tile-icon sky">
            <Bot size={24} />
          </span>
          <h2>Maria</h2>
          <p>Triagem e agendamento</p>
          <div className="station-actions">
            <span className={`tag ${connected && (mariaActive || pilot) ? 'status-confirmed' : 'status-cancelled'}`}>
              {state}
            </span>
            {canManage && supabase && (
              <Button disabled={updating} onClick={() => {
                if (mariaActive) void changeAgents({ maria_enabled: false });
                else setRules('activate');
              }}>{mariaActive ? 'Desativar Maria' : 'Ativar Maria'}</Button>
            )}
          </div>
        </article>
        <article className="station card">
          <span className="tile-icon blue"><CalendarCheck size={24} /></span>
          <h2>Confirmação de consultas</h2>
          <p>Lembrete por WhatsApp às 8h no dia da consulta.</p>
          <div className="station-actions">
            <span className={`tag ${remindersActive && connected ? 'status-confirmed' : ''}`}>
              {remindersActive ? (connected ? 'Ativo' : 'WhatsApp desconectado') : 'Desativado'}
            </span>
            {canManage && supabase && (
              <Button disabled={updating} onClick={() => {
                if (!remindersActive && !connected) {
                  setAgentError('Conecte o WhatsApp da clínica para ativar os lembretes.');
                  return;
                }
                void changeAgents({ appointment_reminders_enabled: !remindersActive });
              }}>{remindersActive ? 'Desativar lembretes' : 'Ativar lembretes'}</Button>
            )}
          </div>
        </article>
        <article className="station card future-station">
          <span className="tile-icon blue"><Headphones size={24} /></span>
          <h2>Pós-consulta</h2>
          <span className="tag">Em breve</span>
        </article>
      </section>
      {agentError && <p className="notice" role="alert">{agentError}</p>}
      <div className="charts">
        <section className="card record-panel">
          <div className="panel-title">
            <h2>Métricas de hoje</h2>
          </div>
          <p>
            Triagens concluídas <strong>{today.filter((row) => row.action_type === 'triage').length}</strong>
          </p>
          <p>
            Consultas marcadas{' '}
            <strong>{today.filter((row) => row.action_type === 'appointment_booked').length}</strong>
          </p>
          <p>Lembretes enviados <strong>{sentReminders}</strong></p>
        </section>
        <section className="card record-panel">
          <div className="panel-title">
            <h2>Atividade recente</h2>
          </div>
          {events.length ? (
            events.slice(0, 15).map((row) => (
              <div className="activity-row" key={row.id}>
                <Sparkles size={15} />
                <span>{row.description}</span>
                <time>{format(new TZDate(row.created_at, tz), 'dd/MM HH:mm')}</time>
              </div>
            ))
          ) : (
            <p className="empty">Nenhuma atividade registrada.</p>
          )}
        </section>
      </div>
      {rules && (
        <Modal
          title={activating ? 'Ativar Maria' : 'Configurar Maria'}
          submitLabel={activating ? 'Ativar Maria' : 'Salvar'}
          close={() => setRules(null)}
          onSave={async (fields) => {
            const hours = Object.fromEntries(
              Array.from({ length: 7 }, (_, index) => index + 1).flatMap((day) => {
                const opens = field(fields, 'opens' + day);
                const closes = field(fields, 'closes' + day);
                if (!opens && !closes) return [];
                if (!opens || !closes || opens >= closes)
                  throw new Error('Informe abertura e fechamento em ordem para cada dia ativo.');
                return [[day, [opens, closes]]];
              }),
            );
            const tag = field(fields, 'booking_tag');
            if (activating) {
              if (!connected) throw new Error('Conecte o WhatsApp da clínica para ativar a Maria.');
              if (!data.professionals.some(professional => professional.active) || !Object.keys(hours).length)
                throw new Error('Cadastre ao menos um profissional ativo e os horários de atendimento.');
            }
            if ((activating || mariaActive) && !data.appointment_tags.some(row => row.id === tag))
              throw new Error('Selecione uma etiqueta para os agendamentos da Maria.');
            await write('clinics', 'update', {
              settings: {
                duration: Number(field(fields, 'duration')),
                hours,
                rules: field(fields, 'rules'),
                maria_auto_close: fields.has('maria_auto_close'),
                maria_booking_tag_id: tag || null,
                ...(activating ? { maria_enabled: true } : {}),
              },
            });
            if (activating) void wakeWhatsAppWorker(AbortSignal.timeout(90_000)).catch(() => {});
          }}
        >
          <div className="form-grid">
            <label>
              Duração padrão (min)
              <input
                type="number"
                name="duration"
                min="5"
                max="480"
                required
                defaultValue={clinic.settings.duration ?? 30}
              />
            </label>
            <label>
              Etiqueta dos agendamentos da Maria
              <select name="booking_tag" defaultValue={clinic.settings.maria_booking_tag_id ??
                (data.appointment_tags.length === 1 ? data.appointment_tags[0].id : '')} required={activating || mariaActive}>
                <option value="">Selecione uma etiqueta</option>
                {data.appointment_tags.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
              </select>
            </label>
            <label className="wide">
              Instruções da clínica
              <textarea name="rules" rows={4} maxLength={4000} defaultValue={clinic.settings.rules} />
            </label>
            <label className="wide check">
              <input name="maria_auto_close" type="checkbox" defaultChecked={clinic.settings.maria_auto_close !== false} />
              Encerrar automaticamente após agendar ou quando o paciente se despedir
            </label>
            {['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo'].map((day, index) => (
              <div className="wide hours" key={day}>
                <strong>{day}</strong>
                <label>
                  Abertura
                  <input
                    aria-label={`Abertura de ${day}`}
                    type="time"
                    name={'opens' + (index + 1)}
                    defaultValue={clinic.settings.hours?.[String(index + 1)]?.[0]}
                  />
                </label>
                <label>
                  Fechamento
                  <input
                    aria-label={`Fechamento de ${day}`}
                    type="time"
                    name={'closes' + (index + 1)}
                    defaultValue={clinic.settings.hours?.[String(index + 1)]?.[1]}
                  />
                </label>
              </div>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}

const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
// Hide the image before the worker rotates its 20-second code.
const qrDisplayMs = 19_000;

async function wakeWhatsAppWorker(signal: AbortSignal) {
  if (workerUrl)
    await fetch(new URL('/health', workerUrl), { mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal });
}

export function Connections({
  data,
  write,
  canManage,
  demo,
  clinicId,
}: {
  data: Data;
  write: Write;
  canManage: boolean;
  demo: boolean;
  clinicId: string;
}) {
  const session = data.whatsapp_sessions[0];
  const rawQr = data.whatsapp_qr[0]?.qr_code;
  const waitingForPairing = !demo && canManage && session?.enabled === true && session.status !== 'connected';
  const expiresAt = waitingForPairing && session.status === 'qr_ready' ? Date.parse(session.updated_at) + qrDisplayMs : 0;
  const [qrImage, setQrImage] = useState<{ raw: string; expiresAt: number; src: string } | null>(null);
  const qr = qrImage && qrImage.raw === rawQr && qrImage.expiresAt === expiresAt ? qrImage.src : '';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [wakingWorker, setWakingWorker] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [gmailOverride, setGmailOverride] = useState<{
    email_address: string;
    active: boolean;
    daily_summary: boolean;
  } | null>(null);
  const gmail = gmailOverride ?? data.gmail_integrations[0];
  useEffect(() => {
    if (!waitingForPairing || !workerUrl) return;
    const controller = new AbortController();
    const wake = () => {
      if (document.visibilityState === 'visible')
        void wakeWhatsAppWorker(controller.signal).catch(() => {});
    };
    wake();
    document.addEventListener('visibilitychange', wake);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', wake);
    };
  }, [waitingForPairing]);
  useEffect(() => {
    const remaining = expiresAt - Date.now();
    if (!rawQr || !expiresAt || remaining <= 0) return;
    let current = true;
    const timer = setTimeout(() => {
      current = false;
      setQrImage(null);
    }, remaining);
    void QRCode.toDataURL(rawQr, { width: 250, margin: 2 })
      .then((src) => {
        if (current) setQrImage({ raw: rawQr, expiresAt, src });
      })
      .catch(() => {
        if (current) setError('Não foi possível gerar a imagem do QR Code.');
      });
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [rawQr, expiresAt]);
  async function refreshQr() {
    setWakingWorker(true);
    setError('');
    try {
      await wakeWhatsAppWorker(AbortSignal.timeout(90_000));
    } catch {
      setError('Não foi possível iniciar o WhatsApp. Tente carregar o QR Code novamente.');
    } finally {
      setWakingWorker(false);
    }
  }
  async function toggle() {
    setBusy(true);
    setError('');
    try {
      await write(
        'whatsapp_sessions',
        session ? 'update' : 'insert',
        session ? { enabled: !session.enabled } : {},
        session?.clinic_id,
      );
    } catch (issue) {
      setError((issue as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function configure(email: string, password?: string, dailySummary = false) {
    if (!demo) {
      const access = (await supabase?.auth.getSession())?.data.session?.access_token;
      if (!workerUrl || !access) throw new Error('A URL do worker e uma sessão válida são necessárias.');
      const response = await fetch(new URL('/gmail', workerUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access },
        body: JSON.stringify({ clinicId, email, password, dailySummary }),
      });
      if (!response.ok)
        throw new Error('Não foi possível atualizar o Gmail. Confira o acesso e a senha de aplicativo.');
    }
    setGmailOverride({ email_address: email, active: Boolean(password), daily_summary: dailySummary });
  }
  return (
    <>
      <Heading title="Ferramentas & Conexões" description="Conecte os canais usados pela sua clínica." />
      <div className="charts connections">
        <section className="card record-panel">
          <span className="tile-icon mint">
            <MessageCircle size={21} />
          </span>
          <h2>WhatsApp</h2>
          <p>
            {session?.status === 'connected'
              ? 'Conectado'
              : qr
                ? 'Aguardando leitura do QR Code'
                : waitingForPairing
                  ? 'Aguardando um novo QR Code. Mantenha esta tela aberta.'
                  : session?.enabled
                    ? 'Aguardando conexão'
                    : 'Desconectado'}
          </p>
          {session?.phone_number && <p>+{session.phone_number}</p>}
          {qr && (
            <div className="qr">
              <ScanLine size={18} />
              <p>Abra Aparelhos conectados no WhatsApp e escaneie o código.</p>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img alt="QR Code para conectar o WhatsApp" src={qr} width={250} height={250} />
            </div>
          )}
          {waitingForPairing && workerUrl && !qr && (
            <Button onClick={refreshQr} disabled={wakingWorker}>
              {wakingWorker ? 'Solicitando QR Code…' : 'Carregar QR Code'}
            </Button>
          )}
          {canManage && (
            <Button variant="default" onClick={toggle} disabled={busy || demo}>
              {session?.enabled ? 'Desativar sessão' : 'Conectar WhatsApp'}
            </Button>
          )}
          {demo && <p className="muted">Sessão de demonstração</p>}
          {error && (
            <p className="notice" role="alert">
              {error}
            </p>
          )}
        </section>
        <section className="card record-panel">
          <span className="tile-icon sky">
            <Mail size={21} />
          </span>
          <h2>Gmail</h2>
          <p>Envio de confirmações de agendamento por SMTP.</p>
          <p>{gmail?.active ? gmail.email_address : 'Nenhuma conta conectada'}</p>
          {canManage && (
            <div className="toolbar-group">
              <Button onClick={() => setMailOpen(true)}>
                {gmail?.active ? 'Editar conexão' : 'Configurar Gmail'}
              </Button>
              {gmail?.active && (
                <Button
                  onClick={() =>
                    void configure(gmail.email_address).catch((issue) => setError(issue.message))
                  }
                >
                  Desconectar
                </Button>
              )}
            </div>
          )}
        </section>
      </div>
      {mailOpen && (
        <Modal
          title="Configurar Gmail"
          close={() => setMailOpen(false)}
          onSave={async (fields) => {
            await configure(
              field(fields, 'email'),
              field(fields, 'password').replace(/\s/g, ''),
              fields.has('daily_summary'),
            );
          }}
        >
          <div className="form-grid">
            <label className="wide">
              Conta Gmail
              <input type="email" name="email" required defaultValue={gmail?.email_address} />
            </label>
            <label className="wide">
              Senha de aplicativo
              <input name="password" type="password" autoComplete="new-password" required minLength={16} />
            </label>
            <label className="wide check">
              <input type="checkbox" name="daily_summary" defaultChecked={gmail?.daily_summary} /> Receber
              resumo diário da clínica
            </label>
          </div>
        </Modal>
      )}
    </>
  );
}
